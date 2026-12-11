# Require two-factor team policy — implementation plan

Spec: `docs/superpowers/specs/2026-12-11-team-require-two-factor-design.md`.
Branches: server `feat/team-policies` from `eb89e26`; client `feat/team-policies` from `5b7b4cd`.
Execution: inline, test first, one commit per task.

## Global constraints

- No Claude/AI attribution anywhere. `gofmt` on touched Go files only; `bunx biome check --write`
  on touched TS files only; never `cargo fmt`, never rustfmt `lib.rs`.
- Server deploys before the client release.

## Task 1 — server: policy package, model, PATCH

- `internal/policy/policy.go`: `HasTwoFactor(db *gorm.DB, user uuid.UUID) (bool, error)`,
  `Blocked(db *gorm.DB, teamID, user uuid.UUID) (string, error)`, const `TwoFactorRequired =
  "two_factor_required"`.
- `models.Team.RequireTwoFactor`; `audit.PolicyChanged = "policy_changed"`.
- `PATCH /teams/:id` takes `name *string`, `require_two_factor *bool`.
- Tests (`internal/teams/policy_test.go`): `TestPolicyOwnerTurnsOnTwoFactor` (needs actor 2FA, 409
  `TWO_FACTOR_NEEDED` without; audit row; team JSON shows it), `TestPolicyMemberCannotChange` (403),
  `TestPolicyRenameStillWorks`, `TestPolicyEmptyPatchRefused` (400).

## Task 2 — server: enforcement

- `accessibleVault`: allowed=false when `policy.Blocked` non-empty.
- `staleTeamEnvelopes`: skip blocked teams. `teamSyncSnapshot`: `teamWire.Blocked`, drop blocked
  teams' vaults, keep members.
- Tests: `TestPolicyBlocksPullAndPush`, `TestPolicySnapshotMarksBlocked` (blocked set, vaults
  omitted, members kept), `TestPolicyNoEnvelopesWhileBlocked`, `TestPolicyUnblocksWithTwoFactor`.

## Task 3 — client Rust

- Migration: `team_records.blocked TEXT NOT NULL DEFAULT ''`; `TeamWire.blocked` stored in
  `apply_team_sync_page`; `local_teams` returns it; `team_vault_recovery_status` → `"blocked"`.
- Tests in `db.rs` test module: snapshot page with `blocked` stores it; status reads "blocked";
  cleared when a later page has none.

## Task 4 — client TS

- `Team.blocked`, `Team.requireTwoFactor` (+ `TeamDto`), `teamsApi.updateTeam` accepts
  `require_two_factor`.
- `vaultStore.fetchVaults` drops `accessState === "blocked"`.
- `account_changed` → team sync + vault refresh.
- TeamManager: owner/admin switch; blocked banner. TeamActivity label.
- Tests: vaultStore hides blocked vaults; TeamManager switch calls API and shows 409 text; banner
  for blocked team; activity label.

## Task 5 — finish

- Full suites (go test -race, cargo test for touched module, vitest, tsc, biome), gap doc row,
  `graphify update .`, push, PRs (server first).
