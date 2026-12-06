# Team Audit Log Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners and admins can see a per-team log of who changed members, invites, shared
vaults and shared items, and when.

**Architecture:** The server writes `team_audit_events` rows inside each team mutation's
transaction, using ids only (no decrypted content), and serves them paged. The client renders
them and resolves vault and item ids to names from its local rows.

**Tech Stack:** Go 1.27 + gin + GORM (SQLite/Postgres); Tauri v2 client, React 19, zustand,
vitest/happy-dom, biome.

**Spec:** `docs/superpowers/specs/2026-12-06-team-audit-log-design.md`

**Repos:**
- Server: `/run/media/nahidujjaman-hridoy/5ECC6955CC69288B/terra/server`, branch
  `feat/team-audit-log` (from f3dc00c). Tasks 1–4.
- Client: `/home/nahidujjaman-hridoy/orca/workspaces/client/dogfish`, branch
  `feat/team-audit-log` (from 962dccc). Task 5.

## Global Constraints

- The server stores ids, the action, the time and `Detail`. `Detail` holds only a team name
  or a role. No host names, IPs, usernames, e-mails or decrypted content.
- Readers: team role `owner` or `admin`. Anyone else gets 403 `FORBIDDEN`.
- Page size 50, max 100. Cursor `before=<id>`. Response `{events, next}`, newest first, the
  same shape as `/me/security-events`.
- Item tables logged: `hosts, groups, keys, identities, snippets, port_forwards, proxies,
  storage_accounts`. Others aren't logged.
- `item_updated` coalescing: same team, actor, item, within 10 min of `LastAt` → `Count++`,
  `LastAt = now`. No other action coalesces.
- Retention 365 days.
- Action strings exactly: `team_created team_renamed invite_sent invite_revoked
  invite_accepted invite_declined member_role_changed member_removed member_left
  vault_created vault_renamed vault_deleted vault_key_rotated item_created item_updated
  item_deleted`.
- Removals done by account-deletion purge are not logged (*ruling in spec spirit*: the
  actor's account is gone; the team's member list already shows the departure).
- Client rules:
  - no Claude attribution;
  - never use `cargo fmt`;
  - run `bunx biome check --write` only on touched files;
  - run `graphify update .` after client code changes.
- Server rules: `gofmt -w` only on files you touch.

## Review Focus

1. A rejected mutation (403, validation error, rolled-back transaction) must leave no audit
   row. → Task 2 test `TestAuditNothingOnRejectedMutation`.
2. A replayed push (same device and operation id → fate `duplicate`) or a stale one
   (`superseded`) must log nothing. → Task 3 test `TestPushAuditSkipsDuplicateAndSuperseded`.
3. An actor or subject whose account was deleted must render as `null` name, not 500, and
   not disappear. → Task 4 test `TestAuditListDeletedActor`.
4. A non-member or a former member asking for a team's log gets 403 and never sees rows of
   another team. → Task 4 test `TestAuditListAccess`.
5. Client: an unknown action, an unknown table, or an item id with no local row must still
   render a sentence. → Task 5 test `falls back for unknown actions and missing items`.

---

### Task 1: Model, writer with coalescing, retention

**Files:**
- Create: `internal/models/team_audit_event.go`
- Create: `internal/audit/audit.go`
- Create: `internal/audit/audit_test.go`
- Modify: `internal/models/models.go` (AutoMigrate list)
- Modify: `internal/purge/purge.go` (old-row cleanup next to security events) and
  `purge_test.go`

**Interfaces:**
- Produces `models.TeamAuditEvent`:
  `ID uint` (pk autoinc), `TeamID uuid.UUID` (index `idx_team_audit_team_id`, priority 1
  with ID 2), `ActorID uuid.UUID`, `Action string`, `SubjectUserID *uuid.UUID`,
  `VaultID *uuid.UUID`, `ItemTable string` (default ''), `ItemID *uuid.UUID`,
  `Detail string` (default ''), `Count int` (default 1), `CreatedAt time.Time`,
  `LastAt time.Time`. `TableName()` returns `"team_audit_events"`.
- Produces `audit.Record(tx *gorm.DB, e models.TeamAuditEvent) error`. It stamps
  `CreatedAt`/`LastAt` from `audit.Now` (a `var Now = time.Now`, for tests) and coalesces
  `item_updated`.
- Produces `audit.ItemTables map[string]bool` (the 8 tables).
- Produces `purge.PurgeOldTeamAuditEvents(db *gorm.DB, now time.Time) (int64, error)`,
  called in `RunPurgeLoop` beside `PurgeOldSecurityEvents`.

- [ ] **Step 1: Write failing tests** in `internal/audit/audit_test.go` (in-memory sqlite +
  `models.AutoMigrate`, as in `teams/handlers_test.go`):
  - `TestRecordCoalescesItemUpdates`: two `item_updated` for the same team, actor and item,
    5 min apart → 1 row, `Count == 2`, `LastAt` = the second time.
  - `TestRecordStartsNewRowAfterWindow`: 11 min apart → 2 rows.
  - `TestRecordDoesNotCoalesceOtherActorsOrActions`: same item, other actor → 2 rows;
    `item_created` twice → 2 rows.

  In `purge_test.go`, `TestPurgeOldTeamAuditEvents`: rows at now−366d and now−10d → 1
  deleted, 1 left.
- [ ] **Step 2: Run** `go test ./internal/audit/ ./internal/purge/` → FAIL (undefined).
- [ ] **Step 3: Implement** the model, `Record` and the purge function, and add the model to
  AutoMigrate. Coalescing looks up the newest row with the same
  (team, actor, action=`item_updated`, item_id) and `last_at >= now-10m`, then updates it.
  Otherwise it inserts.
- [ ] **Step 4: Run** `go test ./...` → PASS (all packages).
- [ ] **Step 5: Commit** `feat(audit): team audit events table and writer`

### Task 2: Log team, invite, member, vault and rotation changes

**Files:**
- Modify: `internal/teams/handlers.go` (POST /teams, PATCH /teams/:id)
- Modify: `internal/teams/invites.go` (create, revoke, accept, decline)
- Modify: `internal/teams/members.go` (PATCH role, DELETE)
- Modify: `internal/teams/vaults.go` (create, PATCH rename, DELETE)
- Modify: `internal/teams/rotation.go` (commit)
- Modify: `internal/teams/sync.go`:
  - `team.create`, `team.rename`, `member.remove`/`member.role`, `vault.rename`/`vault.delete`,
    `vault.create`, `invite.create`, `invite.accept`/`invite.decline`, `vault.rotate`;
  - not `team.delete`.
- Create: `internal/teams/audit_test.go`

**Interfaces:**
- Consumes `audit.Record` (Task 1).
- Each call sits inside the same transaction as the write. When a REST route writes
  without a transaction (for example, the team rename is a single `Updates`), wrap the write
  and the `Record` in `db.Transaction`.
- Fields per action are listed in the spec table:
  - `invite_*`: `SubjectUserID` = the invite's recipient user id; `invite_sent` has
    `Detail` = role.
  - `member_removed` vs `member_left`: the actor is not / is the subject.
  - `team_renamed`: `Detail` = the trimmed new name.

- [ ] **Step 1: Write failing tests** in `audit_test.go`. Use the router harness copied
  from `TestTeamCreateAndListIsolation` into a helper `auditHarness(t)`, which returns db,
  a request func and seeded owner/admin/member ids.
  - `TestAuditTeamAndMemberRoutes`. Create team, rename, invite a user as admin (seed the
    recipient with a user key, as the existing invite tests do), accept, change role to
    member, then remove. Assert this action sequence, oldest first:
    `team_created, team_renamed, invite_sent, invite_accepted, member_role_changed,
    member_removed`, and also assert:
    - `invite_sent`: `Detail == "admin"`, `SubjectUserID` = the recipient;
    - `team_renamed`: `Detail` = the new name.
  - `TestAuditMemberLeft`: a member deletes themselves → `member_left`, `SubjectUserID` nil
    or self (pick one, assert it).
  - `TestAuditVaultRoutes`: create, rename, delete a team vault →
    `vault_created, vault_renamed, vault_deleted`, each with `VaultID` set.
  - `TestAuditTeamSyncOperations`: the same team.create / team.rename / vault.create via
    `POST /teams/sync` → same actions.
  - `TestAuditNothingOnRejectedMutation`: a member tries to rename (403) and an admin sends
    an empty name (400) → no `team_renamed` rows.
  - Rotation: add a `vault_key_rotated` assertion to an existing rotation commit test in
    `rotation_test.go` rather than building a new setup.
- [ ] **Step 2: Run** `go test ./internal/teams/ -run Audit` → FAIL (no rows).
- [ ] **Step 3: Implement** the `audit.Record` calls at each site listed above.
- [ ] **Step 4: Run** `go test ./...` → PASS.
- [ ] **Step 5: Commit** `feat(teams): record team changes in the audit log`

### Task 3: Log item changes pushed into team vaults

**Files:**
- Modify: `internal/sync/handlers.go`. In `HandlePush`'s loop, after `applyOperation`
  returns fate `"accepted"`, call the new helper. `applyOperation` must report whether the
  record existed before: add an unexported field `existed bool` on the result, or return it,
  whichever is the smaller change.
- Create: `internal/sync/handlers_audit_test.go`

**Interfaces:**
- Consumes `audit.Record`, `audit.ItemTables`.
- Log only when `vault.TeamID != nil` and `audit.ItemTables[operation.Table]`. Action:
  - `deleted_at` non-nil → `item_deleted`;
  - otherwise existed → `item_updated`;
  - otherwise `item_created`.

  `TeamID` comes from the vault, `ActorID` from the request user, `VaultID` and `ItemID`
  from the operation.

- [ ] **Step 1: Write failing tests**, reusing the team-vault push setup in
  `handlers_team_test.go`:
  - `TestPushAuditCreateUpdateDelete`: push a host create, then an update, then a delete
    (each with a newer `edited_at`) → `item_created, item_updated, item_deleted`, with
    `ItemTable == "hosts"` and the right `VaultID` and `ItemID`.
  - `TestPushAuditSkipsDuplicateAndSuperseded`: resend the same operation id → no new row;
    push an older `edited_at` → no new row.
  - `TestPushAuditSkipsPersonalVaultsAndOtherTables`: a host in a personal vault → no row; a
    `session_preferences` (or `workspaces`) record in a team vault → no row.
- [ ] **Step 2: Run** `go test ./internal/sync/ -run PushAudit` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `go test ./...` → PASS.
- [ ] **Step 5: Commit** `feat(sync): record shared item changes in the team audit log`

### Task 4: Read endpoint

**Files:**
- Create: `internal/teams/audit.go` (route registered from `RegisterRoutes`)
- Modify: `internal/teams/audit_test.go`

**Interfaces:**
- `GET /teams/:id/audit?before=&limit=`. On success:
  `auth.Success(c, 200, gin.H{"events": [...], "next": *uint})`.
- Event view JSON:
  - `id, action, detail, vault_id, item_table, item_id, count, created_at, last_at`;
  - `actor` and `subject`: `{id, name, email, avatar_url}` or `null` (subject only).
    `name`/`email` come from a LEFT JOIN on users; a missing user → `""`.

  The client treats `""` as a deleted account (*ruling*: keeps the JSON shape stable;
  spec said null, empty string is equivalent for display).
- Errors:
  - bad team id → 400 `VALIDATION_ERROR`;
  - role neither owner nor admin (including non-member) → 403 `FORBIDDEN`.

- [ ] **Step 1: Write failing tests:**
  - `TestAuditListAccess`: owner 200, admin 200, member 403, stranger 403. A second team's
    rows never appear.
  - `TestAuditListPaging`: 120 rows → page 1 has 50, newest first, with `next` = the last id;
    `before=next` gives the next 50; `limit=500` is capped to 100.
  - `TestAuditListDeletedActor`: an actor whose users row is deleted → 200, `actor.id` set,
    `actor.name == ""`.
  - Actor joined: `actor.name` and `actor.email` match the seeded user.
- [ ] **Step 2: Run** `go test ./internal/teams/ -run AuditList` → FAIL (404).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `go test ./...` and `go vet ./...` → PASS.
- [ ] **Step 5: Commit** `feat(teams): audit log endpoint`

### Task 5: Client Activity section

**Files:**
- Modify: `src/lib/api/teams.ts`. Add `TeamAuditEvent` and `TeamAuditPerson` types and
  `teamsApi.audit(teamId, before?)` (or whatever the existing export object is called),
  modelled on `securityEventsApi.list`.
- Create: `src/components/teams/managers/TeamActivity.tsx` and `TeamActivity.test.tsx`
- Modify: `src/components/teams/managers/TeamManager.tsx`. Render
  `<TeamActivity teamId=… />` under the members/vaults area when `canManage`, with heading
  "Activity".
- Modify: `docs/analysis/2026-11-14-termoso-gap-analysis.md`. Mark the audit-log row
  `— **done** (2026-12-06, `feat/team-audit-log`)`.

**Interfaces:**
- Consumes the Task 4 endpoint `/api/v1/teams/:id/audit`.
- Name resolution:
  - Vault names come from `useSharedVaultStore().sharedVaults` (match `vaultId`).
  - Item names come from `listRows(table, vaultId, true)` (`src/lib/db/db.ts`), once per
    (vault, table) pair seen on the page, cached in component state. A row with `deleted_at`
    adds " (deleted)".
  - Missing row → the kind word.
- Exported `eventSentence(e, names): string` (pure, tested). Kind words: `hosts→host,
  groups→group, keys→key, identities→identity, snippets→snippet, port_forwards→port
  forward, proxies→proxy, storage_accounts→storage account`. Sentences:
  - `item_created` "created host prod-db in Ops"; `item_updated` "edited …";
    `item_deleted` "deleted …";
  - `invite_sent` "invited Carol as admin"; `invite_revoked` "cancelled Carol's invite";
  - `invite_accepted` "joined the team"; `invite_declined` "declined the invite";
  - `member_role_changed` "made Carol member"; `member_removed` "removed Carol";
    `member_left` "left the team";
  - `vault_created` "created vault Ops"; `vault_renamed` "renamed vault Ops";
    `vault_deleted` "deleted vault Ops"; `vault_key_rotated` "rotated the key of Ops";
  - `team_created` "created the team"; `team_renamed` "renamed the team to X";
  - unknown → "Team activity".
- Row display:
  - actor name (or "Deleted account" when `name === ""`) plus the sentence;
  - `(N×)` when `count > 1`;
  - `formatRelativeTime(created_at)`.
- On a 403 the component renders nothing.

- [ ] **Step 1: Write failing tests.**

  `TeamActivity.test.tsx` (mock `apiFetch` / `invoke` as `RecentActivity.test.tsx` does):
  - `describes item edits with names from the local vault`:
    - an `item_updated` event for host h1 in vault v1;
    - `listRows` returns `{id:"h1", name:"prod-db"}`;
    - shared vault v1 is named "Ops";
    - expect text "Alice edited host prod-db in Ops".
  - `marks deleted items`: the row has `deleted_at` → "prod-db (deleted)".
  - `falls back for unknown actions and missing items`: action `"future_thing"` → "Team
    activity"; an item with no local row → "edited host in Ops".
  - `shows Deleted account for removed users`.
  - `pages with Show more`: the first page has `next: 7` → click → called with `before=7`.
  - `renders nothing when the server says 403`.

  `teams.test.ts`: `audit` builds `/api/v1/teams/t1/audit` and `…?before=5`.
- [ ] **Step 2: Run** `bunx vitest run src/components/teams src/lib/api/teams.test.ts` → FAIL.
- [ ] **Step 3: Implement** the API, the component and the wiring. Update the gap doc.
- [ ] **Step 4: Run** `bunx vitest run` (full), `bunx tsc --noEmit`, `bunx biome check --write`
  on the touched files → all pass. Then `graphify update .`.
- [ ] **Step 5: Commit** `feat(teams): Activity log on the team screen`
