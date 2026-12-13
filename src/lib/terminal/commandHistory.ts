import { load } from "@tauri-apps/plugin-store";
import { decryptSecret, encryptSecret } from "@/lib/crypto/crypto";
import { useAuthStore } from "@/stores/auth/authStore";

const STORE_FILE = "command-history.json";
const RECORD_TYPE = "command_history";
const MAX_PER_HOST = 500;
const MAX_COMMAND = 1000;
const SAVE_MS = 1000;
/** A failed load (vault locked) is tried again after this long. */
const RETRY_MS = 10_000;

/** One account's commands per host, oldest first. */
type History = Map<string, string[]>;

interface AccountState {
  history: History;
  /** The saved history has been read; until then saving would overwrite it. */
  loaded: boolean;
  loading: boolean;
  failedAt: number;
  dirty: boolean;
  saveTimer?: ReturnType<typeof setTimeout>;
}

const accounts = new Map<string, AccountState>();
/** Bumped by a clear or forget, so a save already under way doesn't write old commands back. */
let epoch = 0;
const listeners = new Set<() => void>();
const changed = () => {
  for (const cb of listeners) cb();
};

/** Calls `cb` when saved history arrives or is cleared; returns the unsubscribe. */
export function onHistoryChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const currentAccount = (): string | null => {
  const s = useAuthStore.getState();
  return s.user?.id ?? s.localAccessAccountId;
};

/** Where a session's commands are kept: per saved host, one for local shells. */
export function historyKey(params: {
  hostId: string;
  connectionType?: string;
  hostUsername?: string;
  hostAddress?: string;
  hostPort?: number;
}): string {
  if (params.connectionType === "local") return "local";
  if (params.hostId.startsWith("direct_"))
    return `direct:${params.hostUsername ?? ""}@${params.hostAddress ?? ""}:${params.hostPort ?? 22}`;
  return params.hostId;
}

function add(history: History, key: string, command: string) {
  const list = (history.get(key) ?? []).filter((c) => c !== command);
  list.push(command);
  if (list.length > MAX_PER_HOST) list.splice(0, list.length - MAX_PER_HOST);
  history.set(key, list);
}

function parse(json: string): History {
  const history: History = new Map();
  const data: unknown = JSON.parse(json);
  if (!data || typeof data !== "object") return history;
  for (const [key, list] of Object.entries(data)) {
    if (!Array.isArray(list)) continue;
    for (const c of list)
      if (typeof c === "string" && c && c.length <= MAX_COMMAND)
        add(history, key, c);
  }
  return history;
}

const openStore = () => load(STORE_FILE, { autoSave: false });

function state(account: string): AccountState {
  forgetOnSignOut();
  let s = accounts.get(account);
  if (!s) {
    s = {
      history: new Map(),
      loaded: false,
      loading: false,
      failedAt: -Infinity,
      dirty: false,
    };
    accounts.set(account, s);
  }
  if (!s.loaded && !s.loading && Date.now() - s.failedAt >= RETRY_MS)
    void loadInto(account, s);
  return s;
}

async function loadInto(account: string, s: AccountState) {
  s.loading = true;
  try {
    const raw = await (await openStore()).get(account);
    const saved =
      typeof raw === "string" ? parse(await decryptSecret(raw)) : new Map();
    // Cleared or forgotten meanwhile: this state is gone and must not come back.
    if (accounts.get(account) !== s) return;
    // Commands run before the load finished are newer than anything saved.
    for (const [key, list] of s.history)
      for (const c of list) add(saved, key, c);
    s.history = saved;
    s.loaded = true;
    if (s.dirty) scheduleSave(account, s);
    changed();
  } catch {
    s.failedAt = Date.now();
  } finally {
    s.loading = false;
  }
}

function scheduleSave(account: string, s: AccountState) {
  s.dirty = true;
  if (!s.loaded) return;
  clearTimeout(s.saveTimer);
  s.saveTimer = setTimeout(() => void save(account, s), SAVE_MS);
}

async function save(account: string, s: AccountState) {
  const started = epoch;
  // The key used is whoever is unlocked now; another account's would expose these commands.
  if (currentAccount() !== account) return;
  try {
    const payload = await encryptSecret(
      JSON.stringify(Object.fromEntries(s.history)),
      RECORD_TYPE,
    );
    if (currentAccount() !== account) return;
    const store = await openStore();
    if (epoch !== started || accounts.get(account) !== s) return;
    await store.set(account, payload);
    await store.save();
    s.dirty = false;
  } catch {
    // Locked: nothing is written in the clear; the next command tries again.
  }
}

export function recordCommand(key: string, command: string): void {
  const account = currentAccount();
  if (!account || !command || command.length > MAX_COMMAND) return;
  const s = state(account);
  add(s.history, key, command);
  scheduleSave(account, s);
}

/** The newest command run on this host that starts with `prefix` and adds to it. */
export function suggestCommand(key: string, prefix: string): string | null {
  const account = currentAccount();
  if (!account || !prefix) return null;
  const list = state(account).history.get(key) ?? [];
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i].length > prefix.length && list[i].startsWith(prefix))
      return list[i];
  return null;
}

const adds = (prefix: string) => (c: string) =>
  c.length > prefix.length && c.startsWith(prefix);

/**
 * Commands that start with `prefix` and add to it: this host's newest first, then every
 * other host's, host by host, each newest first.
 */
export function historyMatches(
  key: string,
  prefix: string,
): { here: string[]; elsewhere: string[] } {
  const account = currentAccount();
  if (!account || !prefix) return { here: [], elsewhere: [] };
  const elsewhere: string[] = [];
  let here: string[] = [];
  for (const [host, list] of state(account).history) {
    const found = list.filter(adds(prefix)).reverse();
    if (host === key) here = found;
    else elsewhere.push(...found);
  }
  return { here, elsewhere };
}

/** Drops every account's commands from memory (sign-out, device reset); the file is untouched. */
export function forgetCommandHistory(): void {
  epoch++;
  for (const s of accounts.values()) clearTimeout(s.saveTimer);
  accounts.clear();
}

let watching = false;
// Subscribed on first use: the auth store imports this module (via device reset) on its way in.
function forgetOnSignOut() {
  if (watching) return;
  watching = true;
  useAuthStore.subscribe((now, before) => {
    const was = before.user?.id ?? before.localAccessAccountId;
    if (was && !(now.user?.id ?? now.localAccessAccountId))
      forgetCommandHistory();
  });
}

/** Forgets the current account's commands, in memory and on disk. */
export async function clearCommandHistory(): Promise<void> {
  const account = currentAccount();
  if (!account) return;
  epoch++;
  const s = accounts.get(account);
  clearTimeout(s?.saveTimer);
  accounts.set(account, {
    history: new Map(),
    loaded: true,
    loading: false,
    failedAt: -Infinity,
    dirty: false,
  });
  changed();
  const store = await openStore();
  await store.delete(account);
  await store.save();
}
