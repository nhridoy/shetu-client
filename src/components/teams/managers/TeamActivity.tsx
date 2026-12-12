import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/common/Avatar";
import { Button } from "@/components/ui/Button";
import {
  type TeamAuditEvent,
  type TeamAuditPerson,
  teamsApi,
} from "@/lib/api/teams";
import { listRows, type TableName } from "@/lib/db/db";
import { formatRelativeTime } from "@/lib/format/relativeTime";
import { useSharedVaultStore } from "@/stores/teams/sharedVaultStore";

/** The server logs ids only; names come from vault data this device has decrypted. */
export interface AuditNames {
  vaults: Record<string, string>;
  /** Keyed by itemKey: ids are only unique per table and vault. */
  items: Record<string, { name: string; deleted: boolean }>;
  /** itemKey → id of the newest item_deleted entry in the loaded log. */
  deletedAt?: Record<string, number>;
}

const itemKey = (vaultId: string, table: string, id: string) =>
  `${vaultId}/${table}/${id}`;

const KINDS: Partial<Record<string, string>> = {
  hosts: "host",
  groups: "group",
  keys: "key",
  identities: "identity",
  snippets: "snippet",
  port_forwards: "port forward",
  proxies: "proxy",
  storage_accounts: "storage account",
};
const ITEM_VERBS: Record<string, string> = {
  item_created: "created",
  item_updated: "edited",
  item_deleted: "deleted",
};

const person = (p: TeamAuditPerson | null) =>
  p?.name || p?.email || "a deleted account";

const GUARD_RAIL_LABELS: Record<string, string> = {
  "keys_only=on": "required key sign-in on team hosts",
  "keys_only=off": "allowed password sign-in on team hosts",
  "require_jump_host=on": "required a jump host for team hosts",
  "require_jump_host=off": "stopped requiring a jump host for team hosts",
  "block_export=on": "blocked exporting team hosts",
  "block_export=off": "allowed exporting team hosts",
};

/** Plain-language description of an entry, without the actor. */
export function eventSentence(e: TeamAuditEvent, names: AuditNames): string {
  const known = e.vault_id ? names.vaults[e.vault_id] : undefined;
  const vault = known ?? "a shared vault";
  // "vault Ops" when known, "a vault" for one that's gone (every vault_deleted entry).
  const vaultName = known ? `vault ${known}` : "a vault";
  const who = person(e.subject);
  switch (e.action) {
    case "item_created":
    case "item_updated":
    case "item_deleted": {
      const kind = KINDS[e.item_table];
      if (!kind) return `${ITEM_VERBS[e.action]} an item in ${vault}`;
      const key =
        e.vault_id && e.item_id
          ? itemKey(e.vault_id, e.item_table, e.item_id)
          : "";
      const item = names.items[key];
      // A deletion logged after this entry wins over a local row that hasn't synced it yet.
      const gone =
        e.action !== "item_deleted" &&
        (!!item?.deleted || (names.deletedAt?.[key] ?? 0) > e.id);
      const article = /^[aeiou]/.test(kind) ? "an" : "a";
      const what = item?.name ? `${kind} ${item.name}` : `${article} ${kind}`;
      return `${ITEM_VERBS[e.action]} ${what}${gone ? " (deleted)" : ""} in ${vault}`;
    }
    case "invite_sent":
      return `invited ${who} as ${e.detail}`;
    case "invite_revoked":
      return `cancelled ${who}'s invite`;
    case "invite_accepted":
      return "joined the team";
    case "invite_declined":
      return "declined the invite";
    case "member_role_changed":
      return `made ${who} ${e.detail}`;
    case "member_removed":
      return `removed ${who}`;
    case "member_left":
      return "left the team";
    case "vault_created":
      return `created ${vaultName}`;
    case "vault_renamed":
      return `renamed ${vaultName}`;
    case "vault_deleted":
      return `deleted ${vaultName}`;
    case "vault_key_rotated":
      return `rotated the key of ${known ?? "a vault"}`;
    case "team_created":
      return e.detail ? `created the team ${e.detail}` : "created the team";
    case "team_renamed":
      return `renamed the team to ${e.detail}`;
    case "policy_changed": {
      if (e.detail === "require_two_factor=on")
        return "turned on required two-factor sign-in";
      if (e.detail === "require_two_factor=off")
        return "turned off required two-factor sign-in";
      if (e.detail === "allowed_ips=off") return "removed the IP address limit";
      const ranges = Number(/^allowed_ips=(\d+)$/.exec(e.detail ?? "")?.[1]);
      if (ranges === 1) return "limited vault access to 1 IP address or range";
      if (ranges > 1)
        return `limited vault access to ${ranges} IP addresses or ranges`;
      const rule = GUARD_RAIL_LABELS[e.detail ?? ""];
      if (rule) return rule;
      if (e.detail === "forwards=off") return "removed the port forward limit";
      const destinations = /^forwards=(\d+)$/.exec(e.detail ?? "")?.[1];
      if (destinations === "0")
        return "turned off port forwards over team hosts";
      if (destinations === "1") return "limited port forwards to 1 destination";
      if (destinations)
        return `limited port forwards to ${destinations} destinations`;
      return "changed the team's rules";
    }
    default:
      // Follows the actor's name, so it reads as a sentence (newer server, unknown action).
      return "made a change";
  }
}

/** Loads item names for every (vault, table) pair on the page that isn't loaded yet. */
async function loadItemNames(
  events: TeamAuditEvent[],
  loaded: Set<string>,
): Promise<AuditNames["items"]> {
  const items: AuditNames["items"] = {};
  const pairs = new Map<string, [TableName, string]>();
  for (const e of events) {
    if (!e.vault_id || !KINDS[e.item_table]) continue;
    const key = `${e.vault_id}/${e.item_table}`;
    if (!loaded.has(key))
      pairs.set(key, [e.item_table as TableName, e.vault_id]);
  }
  await Promise.all(
    [...pairs].map(async ([key, [table, vaultId]]) => {
      try {
        for (const row of await listRows(table, vaultId, true))
          if (row.name)
            items[itemKey(vaultId, table, row.id)] = {
              name: row.name,
              deleted: !!row.deleted_at,
            };
        loaded.add(key);
      } catch {
        // Not readable now: entries keep the kind word, and the next page tries again.
      }
    }),
  );
  return items;
}

// The heading lives here so a 403/404 hides the whole section, not just its list.
function Section({ children }: { children: ReactNode }) {
  return (
    <div className="mt-6 space-y-3 border-t border-dark-700 pt-6">
      <h3 className="text-sm font-medium text-white">Activity</h3>
      {children}
    </div>
  );
}

/** Team screen → Activity: the team's audit log, newest first. Owner and admins only. */
export default function TeamActivity({ teamId }: { teamId: string }) {
  const sharedVaults = useSharedVaultStore((s) => s.sharedVaults);
  const [events, setEvents] = useState<TeamAuditEvent[] | null>(null);
  const [items, setItems] = useState<AuditNames["items"]>({});
  const [loaded] = useState(() => new Set<string>());
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (before?: number) => {
      setBusy(true);
      setError(false);
      try {
        const page = await teamsApi.audit(teamId, before);
        const found = await loadItemNames(page.events, loaded);
        setItems((prev) => ({ ...prev, ...found }));
        setEvents((prev) =>
          before === undefined
            ? page.events
            : [...(prev ?? []), ...page.events],
        );
        setNext(page.next);
      } catch (err) {
        // 403: not an owner or admin. 404: a server from before the log existed.
        const status = (err as { status?: number }).status;
        if (status === 403 || status === 404) setForbidden(true);
        else setError(true);
      } finally {
        setBusy(false);
      }
    },
    [teamId, loaded],
  );

  useEffect(() => {
    void load();
  }, [load]);

  if (forbidden) return null;
  if (error && !events) {
    return (
      <Section>
        <div className="flex items-center gap-3 text-sm text-dark-400">
          Couldn't load team activity.
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      </Section>
    );
  }
  if (!events)
    return (
      <Section>
        <p className="text-sm text-dark-400">Loading…</p>
      </Section>
    );

  const deletedAt: Record<string, number> = {};
  for (const e of events)
    if (e.action === "item_deleted" && e.vault_id && e.item_id) {
      const key = itemKey(e.vault_id, e.item_table, e.item_id);
      deletedAt[key] = Math.max(deletedAt[key] ?? 0, e.id);
    }
  const names: AuditNames = {
    vaults: Object.fromEntries(sharedVaults.map((v) => [v.id, v.name])),
    items,
    deletedAt,
  };
  return (
    <Section>
      {events.length === 0 ? (
        <p className="text-sm text-dark-400">No activity yet</p>
      ) : (
        <ul className="divide-y divide-dark-800 rounded-lg border border-dark-700">
          {events.map((e) => (
            <li key={e.id} className="flex items-start gap-3 px-3 py-2">
              <Avatar
                id={e.actor.id}
                name={e.actor.name}
                email={e.actor.email}
                avatarUrl={e.actor.avatar_url}
              />
              <div className="min-w-0 flex-1 break-words text-sm text-dark-300">
                <span className="font-medium text-white">
                  {e.actor.name || e.actor.email || "Deleted account"}
                </span>{" "}
                {eventSentence(e, names)}
                {e.count > 1 && (
                  <span className="text-dark-500"> ({e.count}×)</span>
                )}
              </div>
              <span className="shrink-0 text-xs text-dark-500">
                {formatRelativeTime(e.count > 1 ? e.last_at : e.created_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="text-xs text-red-400">Couldn't load team activity.</p>
      )}
      {next !== null && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void load(next)}
        >
          Show more
        </Button>
      )}
    </Section>
  );
}
