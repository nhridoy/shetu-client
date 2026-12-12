# Team IP allow-list — design (2026-12-12)

## Why

Second server-enforced team policy, after "require two-factor" (2026-12-11). Termoso enforces an
IP allow-list on the server; owners use it to keep shared vault data on office or VPN networks.
Clean-room: idea only, our own design and code.

## What

- Owners and admins set a list of addresses for a team: single IPs or CIDR ranges, IPv4 and IPv6,
  at most 50. Empty list = no limit (default).
- A member whose request comes from outside the list gets **no vault data** for that team, exactly
  like the two-factor rule: no vaults in the team snapshot, no key envelopes, empty team vault
  list, and HTTP 423 on vault pull/push, key-envelope and rotation routes. Members stay members;
  team management (members, invites, rules) is not limited, so nobody is locked out.
- Setting a non-empty list requires the actor's own current address to be in it (409
  `IP_NOT_IN_LIST`, message names the address). Clearing the list never needs it.
- Every real change is recorded as `policy_changed` with detail `allowed_ips=<n>` or
  `allowed_ips=off`.
- Only owners and admins receive the list (team snapshot `allowed_ips`, array). Members only see
  `blocked: "ip_not_allowed"` when it applies: office ranges are not shown to everyone.

## How (decided)

- Server: `teams.allowed_ips` text column, normalized prefixes joined by `\n` (`netip`; a bare
  address becomes /32 or /128; IPv4-mapped IPv6 is unmapped before matching). Not in the team's
  JSON (`json:"-"`); `teamWire` carries it for owners and admins.
- The request address is gin's `c.ClientIP()`, which trusts forwarding headers only from
  `TRUSTED_PROXIES`. An unknown address is outside every non-empty list (fail closed).
- `policy.Blocked(db, team, user, ip)` / `BlockedBy(team, hasTwoFactor, ip)` check two-factor
  first, then the address. 423 responses carry a reason-specific code: `TWO_FACTOR_REQUIRED` or
  `IP_NOT_ALLOWED`. Still never 403 (403 revokes a vault on the client for good).
- Client: `TeamRecord.allowed_ips` (text, `\n`-joined) stored from team sync; Team → Rules shows a
  textarea + Save for owners/admins, a banner for blocked members per reason. Activity labels for
  the new detail. Vault hiding reuses the existing `blocked` path.

## Approaches considered

1. **Block vault data only (chosen).** Same shape as the two-factor rule; no lockout; small.
2. Block every team route, including management. Stronger against a stolen owner session, but an
   owner on a train locks the whole team out, and two-factor already covers stolen sessions better.
3. Client-side check only. Useless: the client can't know its public address reliably and can be
   modified.

## Known limits

- Moving networks: blocked state refreshes on the next team sync (poll, or live-connection
  reconnect, which a network change triggers). Until then a vault sync may log one 423.
- An owner or admin outside the list can still edit it (needed to avoid lockout).
- The list limits what the server sends, not what a device already has. Vault rows and team keys
  synced on an approved network stay cached on the device and stay readable offline after the
  member moves elsewhere. Owners must not rely on the list to keep existing data on approved
  networks. Nothing revokes copies or keys a device already holds: removing a member and rotating
  the vault key only keeps data written after the rotation away from them.
- Address checks are only as good as `TRUSTED_PROXIES` on the deployment.
- Non-goals: per-member exceptions, time windows, country rules, management-route blocking.
