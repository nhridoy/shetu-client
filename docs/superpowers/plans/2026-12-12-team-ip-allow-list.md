# Team IP allow-list Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** Owners/admins limit a team's vault data to listed IP ranges; server-enforced.

**Architecture:** Extend `internal/policy` with an address check next to two-factor; thread the
request IP (`c.ClientIP()`) to every policy call; client stores the list and shows Rules UI.

**Tech Stack:** Go/gin/gorm (`net/netip`), Rust/rusqlite, React 19/zustand/vitest.

**Spec:** docs/superpowers/specs/2026-12-12-team-ip-allow-list-design.md

## Global Constraints

- Blocked status stays 423, never 403. Codes: `TWO_FACTOR_REQUIRED`, `IP_NOT_ALLOWED`.
- Reason strings: `two_factor_required`, `ip_not_allowed`. Two-factor wins when both apply.
- Max 50 entries; unknown client IP is outside any non-empty list.
- Setting a non-empty list: actor's IP must be inside, else 409 `IP_NOT_IN_LIST`.
- Audit: `policy_changed`, detail `allowed_ips=<n>` / `allowed_ips=off`, only on real change.
- `allowed_ips` only sent to owners/admins.
- No `cargo fmt`; rustfmt never on lib.rs/db.rs; biome/gofmt only on touched files.

## Review Focus

- IPv4-mapped IPv6 client address (`::ffff:203.0.113.5`) matching an IPv4 range.
- Spoofed `X-Forwarded-For` from an untrusted peer must not pass the check.
- Envelope filter and snapshot use the same decision per team (both reasons).
- A member must never receive `allowed_ips`.
- Old client (no `allowed_ips` field) still applies the snapshot.

---

### Task 1: policy package — address list

**Files:** `internal/policy/policy.go`, `internal/policy/policy_test.go`

- [ ] Test `TestParseAllowList`: `["203.0.113.5", "10.0.0.0/8", " 2001:db8::/32 ", "10.1.2.3/8"]`
  → `["203.0.113.5/32","10.0.0.0/8","2001:db8::/32"]` (masked, deduped, trimmed, blanks dropped);
  `"nope"` → error; 51 entries → error.
- [ ] Test `TestAllowedFrom`: list `"10.0.0.0/8\n203.0.113.5/32"`; `10.2.3.4` true;
  `::ffff:10.2.3.4` true; `198.51.100.1` false; `""` false; empty list → true for anything.
- [ ] Test `TestBlockedBy`: 2FA wins; IP reason when 2FA ok and address outside.
- [ ] Implement `ParseAllowList([]string) ([]string, error)`, `AllowedFrom(list, ip string) bool`,
  `BlockedBy(team, hasTwoFactor bool, ip string) string`, `Blocked(db, teamID, user, ip)`,
  `CodeFor(reason) string`, `MessageFor(reason) string`; const `IPNotAllowed`.

### Task 2: server enforcement + PATCH

**Files:** `models/team.go`, `teams/{handlers,sync,rotation,vaults}.go`, `sync/handlers.go`,
tests `teams/ip_policy_test.go`, `sync/policy_test.go`.

- [ ] Tests: PATCH sets list (normalized, audit `allowed_ips=2`), refuses list without actor IP
  (409 `IP_NOT_IN_LIST`), clears (`allowed_ips=off`), no audit on same list, 400 on bad entry;
  snapshot marks `ip_not_allowed`, hides vaults, keeps members; owner gets `allowed_ips`, member
  doesn't; envelopes withheld; key-envelope/rotation/team vault list refuse (423 `IP_NOT_ALLOWED`);
  sync pull/push 423 `IP_NOT_ALLOWED`; spoofed X-Forwarded-For ignored.
- [ ] `Team.AllowedIPs string gorm:"type:text;not null;default:''" json:"-"`;
  `teamWire.AllowedIPs []string json:"allowed_ips,omitempty"` for owner/admin.
- [ ] Thread `ip string` through `rotationVault`, `applyTeamSyncOperation`,
  `applyTeamVaultRotation`, `teamSyncSnapshot`, `staleTeamEnvelopes`, `blockedTeamVault`.

### Task 3: client Rust store

**Files:** `src-tauri/src/db.rs`, `src-tauri/src/team_sync.rs`

- [ ] Test: wire `allowed_ips: ["10.0.0.0/8","203.0.113.5/32"]` stored `\n`-joined and listed;
  missing field → `""`.
- [ ] `TeamWire.allowed_ips: Vec<String>` (serde default), `TeamRecord.allowed_ips: String`,
  migration `("team_records","allowed_ips","TEXT NOT NULL DEFAULT ''")`.

### Task 4: client UI

**Files:** `lib/api/teams.ts`, `stores/teams/teamStore.ts`, `TeamPolicy.tsx`, `TeamActivity.tsx`,
tests beside each.

- [ ] Tests: store maps `allowedIps` (split, blanks dropped) and `setAllowedIps` PATCHes
  `{allowed_ips: [...]}` then updates team; TeamPolicy textarea saves list, shows server message on
  `IP_NOT_IN_LIST`, banner for `ip_not_allowed`; activity labels `allowed_ips=2` → "limited vault
  access to 2 IP ranges", `allowed_ips=off` → "removed the IP address limit".

### Task 5: finish

- [ ] Gap doc row, full suites (`go test -race ./...`, vitest, tsc, `cargo test --lib`), fresh
  review, PRs (server first).
