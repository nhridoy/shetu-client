# Team presence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (native, as for prior features).

**Goal:** Team members see who is online and which shared hosts each is connected to.

**Architecture:** Server keeps per-device presence in memory beside the live hub, publishes a data-free
`presence` signal to teammates on change, and serves `GET /teams/:id/presence`. The client reports its
connected shared hosts with `PUT /me/presence` and shows a dot plus "Connected to …" on the team page.

**Tech Stack:** Go (gin, gorm, sqlite tests), React 19 + zustand + vitest.

**Spec:** `docs/superpowers/specs/2026-12-11-team-presence-design.md`

## Global Constraints

- Server never stores or logs presence; memory only.
- Only team-vault hosts are reported; a report carries `vault_id` + `item_id`, never names.
- A device counts as online only with an open live stream AND a `visible: true` report.
- Offline after 30 s grace from the device's last stream closing.
- `PUT /me/presence`: ≤ 50 hosts, item ids ≤ 64 chars (else 400); hosts in vaults outside the caller's
  active teams are dropped; must NOT be behind `notifyAfterTeamWrite`.
- Signal name: `presence`. Setting copy: "Show my activity to teammates".
- Repos: server `/run/media/nahidujjaman-hridoy/5ECC6955CC69288B/terra/server` branch `feat/team-presence`;
  client this worktree, branch `feat/team-presence`. gofmt touched Go files only; biome on touched TS.

## Review Focus

1. Token-refresh reconnect inside the grace: no `presence` signal, member stays online.
2. Hidden device with an open stream never appears online, even before its first report.
3. A host in a vault of a team the viewer is not in never appears in that team's presence.
4. Two devices of one user: closing one keeps the user online and keeps the other's hosts.
5. Client: a burst of pane connects sends one PUT; an unchanged set sends none.

---

### Task 1: Server presence state (internal/live/presence.go)

**Interfaces — Produces:**
- `type HostRef struct { VaultID uuid.UUID \`json:"vault_id"\`; ItemID string \`json:"item_id"\` }`
- `type Presence` with `Report(user uuid.UUID, device string, visible bool, hosts []HostRef)`,
  `Snapshot(user uuid.UUID) (online bool, hosts []HostRef)` (dedup across visible online devices),
  `OnChange func(user uuid.UUID)` (called outside the lock when the user's visible snapshot changes),
  `Grace time.Duration` (default 30 s; tests set small).
- `var DefaultPresence = NewPresence()`; Hub calls `DefaultPresence.streamOpened/streamClosed(user, device)`
  from `Subscribe`/cancel (and on hub-forced close).

- [ ] Tests (`presence_test.go`): report-then-stream is online; stream-only (no report) is offline;
  `visible:false` is offline with no hosts; stream close → still online before grace, offline after,
  OnChange fired once; reopen within grace → no OnChange; two devices: closing one keeps the other's hosts;
  identical re-report → no OnChange.
- [ ] Implement; `go test ./internal/live/`.

### Task 2: Server routes (internal/teams/presence.go, livetest helper)

**Interfaces — Consumes:** Task 1. **Produces:** `PUT /me/presence`, `GET /teams/:id/presence`,
`live.KindPresence = "presence"`; `teams.RegisterRoutes` sets `live.DefaultPresence.OnChange` to publish
`presence` to the union of active members of the user's teams.

- [ ] Tests (`presence_test.go`): PUT filters a foreign-team vault; PUT 400 on 51 hosts and on a 65-char id;
  GET 403 for a non-member; GET returns online + only that team's hosts; teammates' streams get `presence`
  on a report, and do NOT get `changed`; a user in no team triggers no publish.
- [ ] Implement; register PUT before the `notifyAfterTeamWrite` group; `go test ./...`; gofmt touched files.

### Task 3: Client API + reporter (src/lib/api/teams.ts, src/lib/teams/presenceReporter.ts)

**Produces:** `teamsApi.presence(teamId)`, `teamsApi.reportPresence(body)`;
`startPresenceReporter(): () => void` wired where the live stream starts; setting `sharePresence` (default true).

- [ ] Tests: connected panes on a shared-vault host → one PUT with that `{vault_id,item_id}`; personal host
  and local shell excluded; burst of changes → one PUT (fake timers); unchanged → none; switch off →
  `{visible:false, hosts:[]}`; 404 stops further PUTs; live reconnect resends.
- [ ] Implement; vitest file passes.

### Task 4: Client UI (TeamManager member row, Settings → Security switch)

- [ ] Tests: online member shows dot + "Online"; with hosts shows "Connected to web-1"; unknown id →
  "a shared host"; `presence` signal refetches; 404 shows nothing; Security page switch toggles
  `sharePresence`, searchable as "Show my activity to teammates".
- [ ] Implement; full vitest, tsc, biome; `graphify update .`.

### Task 5: Finish

- [ ] Fresh-context review of both diffs; fix Critical/Important test-first.
- [ ] Commit (no attribution), push both branches, open server PR then client PR (client notes server
  dependency), update gap doc row.
