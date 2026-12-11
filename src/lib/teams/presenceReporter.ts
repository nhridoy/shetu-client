import { type PresenceHost, TeamApiError, teamsApi } from "@/lib/api/teams";
import { findAllLeaves } from "@/lib/common/treeUtils";
import { listRows } from "@/lib/db/db";
import { getSession } from "@/lib/terminal/sessionManager";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { useSyncStore } from "@/stores/sync/syncStore";
import { useTerminalStore } from "@/stores/terminal/terminalStore";
import { useVaultStore, VAULT_KIND_TEAM } from "@/stores/vault/vaultStore";

const DEBOUNCE_MS = 1000;
// Said again now and then, in case the server lost it (a restart, a failed report).
const REFRESH_MS = 5 * 60_000;
// The server's limit; more open sessions than this are rare and simply not all shown.
const MAX_HOSTS = 50;
const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60_000;

// Every synced team vault, not just the team the Teams page is showing.
const teamVaultIds = () =>
  useVaultStore
    .getState()
    .vaults.filter((v) => v.kind === VAULT_KIND_TEAM)
    .map((v) => v.id)
    .sort();

function connectedHostIds(): string[] {
  const ids = new Set<string>();
  for (const tab of useTerminalStore.getState().tabs)
    for (const leaf of findAllLeaves(tab.root)) {
      if (leaf.connectionStatus !== "connected" || !leaf.hostId) continue;
      // A serial line is local hardware, not a shared host session. The session holds the
      // protocol it actually connected with; the pane may not say, and the saved host can be
      // edited while connected.
      const kind =
        getSession(leaf.id)?.params.connectionType ?? leaf.connectionType;
      if (kind !== "serial") ids.add(leaf.hostId);
    }
  return [...ids].sort();
}

/**
 * Only hosts stored in a shared (team) vault are reported, by id. Throws rather than return a
 * partial list, so a vault that can't be read now never makes a host look closed.
 */
async function presenceBody(): Promise<{
  visible: boolean;
  hosts: PresenceHost[];
}> {
  if (!useSettingsStore.getState().settings.sharePresence)
    return { visible: false, hosts: [] };
  const ids = new Set(connectedHostIds());
  const hosts: PresenceHost[] = [];
  if (ids.size > 0)
    for (const vaultId of teamVaultIds())
      for (const row of await listRows("hosts", vaultId))
        if (ids.has(row.id)) hosts.push({ vault_id: vaultId, item_id: row.id });
  hosts.sort(
    (a, b) =>
      a.vault_id.localeCompare(b.vault_id) ||
      a.item_id.localeCompare(b.item_id),
  );
  return { visible: true, hosts: hosts.slice(0, MAX_HOSTS) };
}

/**
 * Tells the server, while the live stream is up, whether this device is visible to teammates
 * and which shared hosts it has a session on. Returns a stop function.
 */
export function startPresenceReporter(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MIN_MS;
  let inputs = "";
  // The last report the server accepted; null forces the next one out.
  let sent: string | null = null;
  // Reports go out one at a time, so an older one can't land after a newer one.
  let queue: Promise<void> = Promise.resolve();
  // Bumped when the server must hear everything again, so a report already in flight
  // can't mark the resend as done.
  let generation = 0;

  const report = async () => {
    clearTimeout(retryTimer);
    if (stopped || !useSyncStore.getState().live) return;
    const gen = generation;
    try {
      // Before settings load, sharePresence is the default, not the user's choice.
      await useSettingsStore.getState().whenLoaded();
      let body = await presenceBody();
      // Turned off while the host list was being read: never send it.
      if (!useSettingsStore.getState().settings.sharePresence)
        body = { visible: false, hosts: [] };
      const json = JSON.stringify(body);
      if (stopped || json === sent) return;
      await teamsApi.reportPresence(body);
      if (gen === generation) sent = json;
      retryMs = RETRY_MIN_MS;
    } catch (err) {
      // An older server has no presence: stop for this session.
      if (err instanceof TeamApiError && err.status === 404) return stop();
      // Any other refusal won't change by asking again.
      if (err instanceof TeamApiError && err.status >= 400 && err.status < 500)
        return;
      if (stopped) return;
      // The server may have applied it anyway: don't let a match with the old report skip the next.
      sent = null;
      retryTimer = setTimeout(enqueue, retryMs);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    }
  };

  // A throw must not break the chain for the rest of the session.
  const enqueue = () => {
    queue = queue.then(report).catch(() => {});
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(enqueue, DEBOUNCE_MS);
  };

  const resendAll = () => {
    sent = null;
    generation++;
    schedule();
  };

  // Terminal state changes often; only a different connected set, switch, vault list or
  // finished sync (a host may have moved into a team vault) counts.
  const onChange = () => {
    if (stopped) return;
    const next = JSON.stringify([
      useSettingsStore.getState().settings.sharePresence,
      connectedHostIds(),
      teamVaultIds(),
      useSyncStore.getState().lastSyncAt,
    ]);
    if (next === inputs) return;
    inputs = next;
    schedule();
  };

  const unsubscribe = [
    useTerminalStore.subscribe(onChange),
    useSettingsStore.subscribe(onChange),
    useVaultStore.subscribe(onChange),
    // The server forgets a device whose stream stayed down: say it all again on reconnect.
    useSyncStore.subscribe((state, prev) => {
      if (state.live && !prev.live && !stopped) resendAll();
      else onChange();
    }),
  ];

  const refresh = setInterval(resendAll, REFRESH_MS);

  function stop() {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    clearInterval(refresh);
    for (const off of unsubscribe) off();
  }

  onChange();
  return stop;
}
