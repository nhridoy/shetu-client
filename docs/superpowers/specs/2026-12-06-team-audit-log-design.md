# Team audit log — design (2026-12-06)

Phase 8 (Teams), first item in `docs/analysis/2026-11-14-termoso-gap-analysis.md` §3.G.
Server: `feat/team-audit-log` from server `origin/main` f3dc00c. Client: `feat/team-audit-log`
from client `origin/main` 962dccc. The user said "pick and dive in", so every choice below
was made by the builder (marked *call*). None of it was agreed in conversation.

## Intent

A team owner or admin can open a team and see who changed what, and when: who joined, left,
was invited or removed, who changed roles, who created, renamed, rotated or deleted a shared
vault, and who created, edited or deleted a host (or key, snippet, …) in it.

## Constraint that shapes it

Team vault items are end-to-end encrypted. The server never sees host names. It does see
who made each change, the table, the record id, the vault id and the time.

**Approach (call):** the server records events with ids only. The client turns record ids
into names from the vault data it has already decrypted. Nothing new is encrypted or
uploaded, and the server can vouch for every entry.

**Rejected:**
- *Client-written encrypted entries* (would add host names and "connected to X"). The server
  can't check them, any member could forge or leave them out, and they would need a new
  encrypted record type.
- *Plaintext names sent alongside writes.* This would break the zero-knowledge promise.

## Goals

- An append-only audit log per team, written in the same transaction as the change it
  describes, so it can't miss an event or record one that never happened.
- Owner and admins can read it. Members get 403 (*call*: members can already see the
  vault contents, but the log shows who did what to people, which is management data).
- Client: an "Activity" section on the team screen, newest first, with "Show more" paging,
  in the same style as Settings → Security → Recent activity.

## Non-goals

- Logging connections ("who connected to prod-db"). The server never sees a connection;
  this would need client-reported events (see Rejected).
- Filters, search, export or CSV. Live push of new entries (the list loads when opened).
- Policies, presence, SSH CA (later Phase 8 items).
- Logging personal-vault changes.

## Anti-goals

- No host names, IPs, usernames or any decrypted content on the server.
- No invitee e-mail copied into the log. Store the invitee's user id; the name comes from
  the users table at read time, like the member list does.
- A burst of edits must not bury everything else (see coalescing).

## Server

**Model** `TeamAuditEvent` (table `team_audit_events`), registered for AutoMigrate in
`models.go`:
`ID uint autoinc`, `TeamID uuid` (index with ID), `ActorID uuid`, `Action string`,
`SubjectUserID *uuid`, `VaultID *uuid`, `ItemTable string` (default ''),
`ItemID *uuid`, `Detail string` (default ''), `Count int` (default 1),
`CreatedAt time.Time`, `LastAt time.Time`.

**Actions** (string constants, *call*):

| Action | Where (both the REST route and its `/teams/sync` twin) | Fields |
|---|---|---|
| `team_created` | POST /teams | Detail = initial name |
| `team_renamed` | PATCH /teams/:id | Detail = new name (team names are already plaintext on the server) |
| `invite_sent` | POST /teams/:id/invites | SubjectUserID = recipient, Detail = role |
| `invite_revoked` | DELETE /teams/:id/invites/:inviteId | SubjectUserID = recipient |
| `invite_accepted` | POST /teams/invites/:id/accept | actor = invitee |
| `invite_declined` | POST /teams/invites/:id/decline | actor = invitee |
| `member_role_changed` | PATCH /teams/:id/members/:userId | SubjectUserID, Detail = new role |
| `member_removed` | DELETE /teams/:id/members/:userId, actor ≠ subject | SubjectUserID |
| `member_left` | same route, actor = subject | — |
| `vault_created` / `vault_renamed` / `vault_deleted` | /teams/:id/vaults routes | VaultID |
| `vault_key_rotated` | POST /vaults/:id/rotation/commit | VaultID |
| `item_created` / `item_updated` / `item_deleted` | sync push into a team vault, fate "applied" | VaultID, ItemTable, ItemID |

`team_deleted` isn't logged: once a team is deleted nobody can open its log.

**Item events:**
- Only these tables: `hosts, groups, keys, identities, snippets, port_forwards, proxies,
  storage_accounts`. History, output chunks, preferences, workspaces and presets are
  noise (*call*).
- The action is chosen like this:
  - `deleted_at` set → deleted;
  - otherwise the record existed before → updated;
  - otherwise → created.
- `duplicate` and `superseded` pushes log nothing.
- An offline edit replayed later is stamped with the time the server applied it.

**Coalescing (call):** an `item_updated` by the same actor on the same item (same table and
vault) within 10 min of that row's `LastAt` replaces the row with one carrying `Count+1`, the
original `CreatedAt` and a new id. The new id keeps the merged row at its latest edit in the
newest-first log. This follows the security-event grouping. Nothing else coalesces.

**Read:** `GET /teams/:id/audit?before=<id>&limit=<n>`:
- owner/admin only;
- page size 50, max 100, cursor `next`, the same shape as `/me/security-events`.

Each event carries:
- `id, action, detail, vault_id, item_table, item_id, count, created_at, last_at`;
- `actor` and `subject` as `{id, name, email, avatar_url}`, joined from users at read time.
  A deleted account shows `null` name and email, keeping only the id.

**Retention (call):** 365 days since an entry's latest activity (`LastAt`, compared in UTC),
purged by the existing purge loop next to security events.
Rows go when their team is hard-deleted. A deleted user's rows stay, as "Deleted account"
(the team's history is the team's).

**Write helper:** `audit.Record(tx, models.TeamAuditEvent)` in a new `internal/audit`
package. It is called inside each mutation's transaction and does the coalescing. It lives
in its own package because `internal/teams` already imports `internal/sync`, so sync can't
import teams. Both import `audit`.

## Client

- `src/lib/api/teams.ts`: `teamAudit(teamId, before?)` with the view types.
- `TeamActivity` component, shown in `TeamManager` when `canManage`:
  - Each row: actor avatar and name, a sentence, relative time, and "(N×)" when coalesced.
  - Example sentences: "Alice edited host **prod-db** in Ops", "Bob invited Carol as admin",
    "Dan rotated the key of Ops".
  - Name resolution:
    - vault id → shared vault name from `sharedVaultStore`;
    - record id → name from that vault's decrypted records, loaded through the existing
      per-vault list commands (hosts/groups via host store fetchers, keys, identities,
      snippets, port forwards, proxies, storage accounts — whatever already exists);
    - unresolvable (deleted or not loaded) → "a host" / "a key" plus "(deleted)" when the
      log has a later `item_deleted` for it.
- Unknown actions from a newer server → "made a change". It follows the actor's name, so it
  has to read as part of a sentence.
- Error and loading states like RecentActivity; 403 → the section is hidden.

## Left to the builder

- The exact per-table client fetchers for name resolution (reuse whatever exists; tables
  without a fetcher show the kind only).
- Whether `TeamActivity` is a tab or a section in `TeamManager` (fit the current layout).
- Test layout: Go tests next to the touched handlers, plus a schema test like
  `team_schema_test.go`; vitest for the API and the component.
