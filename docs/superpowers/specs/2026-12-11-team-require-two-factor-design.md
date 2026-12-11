# Team policy: require two-factor sign-in

Date: 2026-12-11. Phase 8 Teams, first policy from the gap doc
(`docs/analysis/2026-11-14-termoso-gap-analysis.md`). The user said "pick and dive in", so the calls
below are mine.

## Why

Team owners want to know every member who can read the team's hosts has two-factor sign-in on their
account. Of the six policies in the gap doc, this one and the IP allow-list are the only ones the
server can enforce: host details are end-to-end encrypted, so keys-only, mandatory jump host,
port-forward allow-list and export ban can only be guard rails inside this app.

## Scope

- In: a per-team switch "Require two-factor sign-in", enforced by the server; the app shows and
  respects it.
- Out (later, separate specs): IP allow-list (needs proxy/Cloudflare client-IP decisions and lockout
  protection); the four in-app guard rails.
- Non-goal: erasing data already on a member's device. The policy stops new team data. To cut
  someone off completely, remove them (that rotates the vault keys).

## Approaches

1. **Block vault data only (chosen).** A member without two-factor stays a member and can still
   manage (owner/admin) and see the team, but gets no vault keys, no items, and can't push.
   Nobody can lock themselves out of managing the policy.
2. Treat a member without two-factor as not a member (in `RoleFor`). Simple, but an owner who lost
   two-factor (account recovery removes it) could no longer turn the policy off or even see the team.
3. Refuse turning two-factor off while in such a team. Can't hold: account recovery removes
   two-factor too (`internal/auth/handlers.go:653`).

## Server (shetu-server)

- `models.Team.RequireTwoFactor bool` (`json:"require_two_factor"`, default false; AutoMigrate adds
  the column).
- New package `internal/policy` (both `sync` and `teams` import it; `teams` already imports `sync`):
  - `HasTwoFactor(db, user) (bool, error)`: a `two_factors` row with `enabled_at` set.
  - `Blocked(db, teamID, user) (string, error)`: `"two_factor_required"` when the team requires it and
    the user lacks it, else `""`.
- `PATCH /teams/:id` (owner/admin, existing rename route) also takes optional `require_two_factor`.
  `name` becomes optional; at least one field is required. Turning it on is refused with 409
  `TWO_FACTOR_NEEDED` unless the actor has two-factor. Audit action `policy_changed`, detail
  `require_two_factor=on|off`. The route group already sends `changed` to members.
- Enforcement (one rule: no vault data while blocked):
  - `sync.accessibleVault`: a team vault is not allowed for a blocked member (pull and push refuse,
    as for a non-member).
  - `staleTeamEnvelopes`: skips blocked teams' vaults (no keys).
  - `teamSyncSnapshot`: each team gets `blocked` (omitted when empty); a blocked team's `vaults` are
    left out. Members stay, so the client's member list and key rotation keep working.
- Unblocking needs nothing new: enabling two-factor already publishes `account_changed`.

## Client (dogfish)

- Rust: `team_records.blocked` column (migration); `TeamWire.blocked` (`#[serde(default)]`),
  stored on each snapshot page; returned from `local_teams`. `team_vault_recovery_status` returns
  state `"blocked"` for a vault whose team is blocked.
- `vaultStore.fetchVaults` leaves out vaults whose `accessState` is `"blocked"`, so they aren't
  listed, selected or synced, and their hosts don't show. Local data and queued edits are kept; the
  vault comes back once the member turns on two-factor.
- `account_changed` also runs team sync and refreshes vaults, so unblocking is immediate.
- Team page:
  - owner/admin: a "Require two-factor sign-in" switch in the team's header area; a 409 shows
    "Turn on two-factor for your own account first."
  - blocked member: an alert banner (same pattern as the owner-deletion banner): "This team requires
    two-factor sign-in. Turn it on in Settings → Security to see its shared vaults."
  - members without two-factor aren't listed to admins in v1 (the server doesn't expose it).
- Activity log label for `policy_changed`: "turned on/off required two-factor".

## Known limits

- Data already on a blocked member's device stays there (hidden in the app, not erased).
- Older clients ignore `blocked`; they keep showing cached data and get refused on sync.
- Server must deploy before the client release.
