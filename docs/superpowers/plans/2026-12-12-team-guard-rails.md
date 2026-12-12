# Team guard rails — implementation plan

**Spec:** docs/superpowers/specs/2026-12-12-team-guard-rails-design.md
**Branches:** server `feat/team-guard-rails` from 7591da9; client `feat/team-guard-rails` from 28e6328.

## Global constraints
- Error text starts "Team policy:". No rustfmt on `ssh.rs`, `ssh_route.rs`, `ssh_auth.rs`, `export.rs`, `db.rs`, `lib.rs`.
- Server deploys before the client release.

## Tasks
1. **Server** (done, 0aff058): `policy.ParseForwardList`; team columns; PATCH; sync wire; audit.
   Tests: `TestParseForwardList`, `TestGuardRailsOwnerSetsAndClears`, `TestGuardRailsReachEveryMember`.
2. **Rust storage**: `TeamWire`/`TeamRecord` fields, migration, insert/upsert/list;
   `team_rules_for_vault` + `TeamRules::allows_forward(host, port)`.
   Tests: record round-trip; rules combine across accounts; matching (`*`, port `*`, case, IPv6 brackets, IP compare).
3. **Rust enforcement**: `resolve_saved_route_as` (require jump, keys_only on target + hops, passwords dropped);
   `try_login` stops before password/keyboard-interactive; `connect_telnet`; `export()`; forward runtime
   (local, dynamic SOCKS, remote).
   Tests: route refused without jump; keys_only set on hops; login with only a password fails under keys_only;
   export refused; forward destination checks.
4. **UI**: api `setGuardRails(teamId, patch)`; store fields + optimistic setter (generation bump, notifyTeamMutation);
   `TeamPolicy` switches; `TeamForwardRules` list; member notes; Activity labels.
   Tests: store mapping/save; component save/error; Activity labels.
5. **Finish**: gap doc row; full suites; fresh opus review; PRs (server first).
