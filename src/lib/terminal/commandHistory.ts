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
    // Commands run before the load finished are newer than anything saved.
    for (const [key, list] of s.history)
      for (const c of list) add(saved, key, c);
    s.history = saved;
    s.loaded = true;
    if (s.dirty) scheduleSave(account, s);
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
  try {
    const payload = await encryptSecret(
      JSON.stringify(Object.fromEntries(s.history)),
      RECORD_TYPE,
    );
    const store = await openStore();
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

/** Forgets the current account's commands, in memory and on disk. */
export async function clearCommandHistory(): Promise<void> {
  const account = currentAccount();
  if (!account) return;
  const s = accounts.get(account);
  clearTimeout(s?.saveTimer);
  accounts.set(account, {
    history: new Map(),
    loaded: true,
    loading: false,
    failedAt: -Infinity,
    dirty: false,
  });
  const store = await openStore();
  await store.delete(account);
  await store.save();
}
