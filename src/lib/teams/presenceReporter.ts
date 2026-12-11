import { type PresenceHost, TeamApiError, teamsApi } from "@/lib/api/teams";
import { findAllLeaves } from "@/lib/common/treeUtils";
import { listRows } from "@/lib/db/db";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { useSyncStore } from "@/stores/sync/syncStore";
import { useTerminalStore } from "@/stores/terminal/terminalStore";
import { useVaultStore, VAULT_KIND_TEAM } from "@/stores/vault/vaultStore";

const DEBOUNCE_MS = 1000;
// Said again now and then, in case the server lost it (a restart, a failed report).
const REFRESH_MS = 5 * 60_000;
// The server's limit; more open sessions than this are rare and simply not all shown.
const MAX_HOSTS = 50;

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
    for (const leaf of findAllLeaves(tab.root))
      if (leaf.connectionStatus === "connected" && leaf.hostId)
        ids.add(leaf.hostId);
  return [...ids].sort();
}

/** Only hosts stored in a shared (team) vault are reported, by id. */
async function presenceBody(): Promise<{
  visible: boolean;
  hosts: PresenceHost[];
}> {
  if (!useSettingsStore.getState().settings.sharePresence)
    return { visible: false, hosts: [] };
  const ids = new Set(connectedHostIds());
  const hosts: PresenceHost[] = [];
  if (ids.size > 0)
    for (const vaultId of teamVaultIds()) {
      try {
        for (const row of await listRows("hosts", vaultId))
          if (ids.has(row.id))
            hosts.push({ vault_id: vaultId, item_id: row.id });
      } catch {
        // Unreadable right now; the next change or reconnect tries again.
      }
    }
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
  let inputs = "";
  // The last report the server accepted; null forces the next one out.
  let sent: string | null = null;
  // Reports go out one at a time, so an older one can't land after a newer one.
  let queue: Promise<void> = Promise.resolve();

  const report = async () => {
    if (stopped || !useSyncStore.getState().live) return;
    const body = await presenceBody();
    const json = JSON.stringify(body);
    if (stopped || json === sent) return;
    try {
      await teamsApi.reportPresence(body);
      sent = json;
    } catch (err) {
      // An older server has no presence: stop for this session.
      if (err instanceof TeamApiError && err.status === 404) stop();
    }
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // A throw must not break the chain for the rest of the session.
      queue = queue.then(report).catch(() => {});
    }, DEBOUNCE_MS);
  };

  // Terminal state changes often; only a different connected set, switch or vault list counts.
  const onChange = () => {
    if (stopped) return;
    const next = JSON.stringify([
      useSettingsStore.getState().settings.sharePresence,
      connectedHostIds(),
      teamVaultIds(),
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
      if (state.live && !prev.live && !stopped) {
        sent = null;
        schedule();
      }
    }),
  ];

  const refresh = setInterval(() => {
    sent = null;
    schedule();
  }, REFRESH_MS);

  function stop() {
    stopped = true;
    clearTimeout(timer);
    clearInterval(refresh);
    for (const off of unsubscribe) off();
  }

  onChange();
  return stop;
}
