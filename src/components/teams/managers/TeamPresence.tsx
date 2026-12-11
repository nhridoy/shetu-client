import { useEffect, useState } from "react";
import { create } from "zustand";
import { type MemberPresence, teamsApi } from "@/lib/api/teams";
import { listRows } from "@/lib/db/db";
import { onLiveSignal } from "@/lib/live/live";
import { useSyncStore } from "@/stores/sync/syncStore";

/** userId → online state and the names of the shared hosts they're connected to. */
export type TeamPresenceView = Record<
  string,
  { online: boolean; hosts: string[] }
>;

// Bumped by each "presence" live signal; open team pages fetch again.
const usePresenceSignal = create<{ n: number }>(() => ({ n: 0 }));
onLiveSignal((kind) => {
  if (kind === "presence") usePresenceSignal.setState((s) => ({ n: s.n + 1 }));
});

// A burst of signals (someone opening several sessions) costs one request.
const FETCH_DELAY_MS = 250;

/** The server sends ids only; names come from vault data this device has decrypted. */
async function resolve(list: MemberPresence[]): Promise<TeamPresenceView> {
  const vaults = new Set(list.flatMap((m) => m.hosts.map((h) => h.vault_id)));
  const names = new Map<string, string>();
  await Promise.all(
    [...vaults].map(async (vaultId) => {
      try {
        for (const row of await listRows("hosts", vaultId))
          if (row.name) names.set(`${vaultId}/${row.id}`, row.name);
      } catch {
        // Unreadable now: those hosts show as "a shared host".
      }
    }),
  );
  const view: TeamPresenceView = {};
  for (const m of list) {
    // One entry per session, even when two hosts share a name.
    const hosts = m.hosts.map(
      (h) => names.get(`${h.vault_id}/${h.item_id}`) ?? "a shared host",
    );
    view[m.user_id] = { online: m.online, hosts };
  }
  return view;
}

/**
 * Presence for the team's members, or null when unknown (loading, or an older server).
 * `members` (any string that changes with the member list) refetches when someone joins,
 * which sends no presence signal. A finished sync refetches too: it can bring host names.
 */
export function useTeamPresence(
  teamId: string,
  members = "",
): TeamPresenceView | null {
  const signal = usePresenceSignal((s) => s.n);
  const synced = useSyncStore((s) => s.lastSyncAt);
  const [state, setState] = useState<{
    teamId: string;
    view: TeamPresenceView;
  } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch on each signal
  useEffect(() => {
    if (!teamId) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      teamsApi
        .presence(teamId)
        .then(resolve)
        .then((view) => {
          if (!cancelled) setState({ teamId, view });
        })
        // An older server (404) or a failed fetch: stale presence would mislead, show none.
        .catch(() => {
          if (!cancelled) setState(null);
        });
    }, FETCH_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [teamId, signal, members, synced]);

  return state?.teamId === teamId ? state.view : null;
}

/** "Online" or "Connected to web-1, db-2" under a member's name; nothing when offline. */
export function PresenceLine({
  presence,
}: {
  presence?: { online: boolean; hosts: string[] };
}) {
  if (!presence?.online) return null;
  const text = presence.hosts.length
    ? `Connected to ${presence.hosts.join(", ")}`
    : "Online";
  return (
    <div className="text-xs text-green-400 truncate" title={text}>
      {text}
    </div>
  );
}
