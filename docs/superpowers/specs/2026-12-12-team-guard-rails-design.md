# Team guard rails — design (2026-12-12)

## Why

Team owners want to limit how shared hosts are used: no passwords, no direct access, no copying
host lists out, no tunnels to arbitrary places. Host data is end-to-end encrypted, so the server
can't see or enforce any of this. It stores the rules and the app enforces them. Completes the
"team policies" row of the termoso gap analysis (MFA and IP allow-list shipped earlier).

## Rules (per team, owners and admins set them, every member's app enforces them)

| Rule | Server field | App behaviour on hosts in the team's vaults |
|---|---|---|
| Keys only | `keys_only` | SSH sign-in skips saved/prompted passwords and keyboard-interactive, on the host and on every jump host. Key, certificate and agent still work; a server that accepts the key and then asks for a one-time code still gets its code prompt. Telnet to team hosts is refused. |
| Require a jump host | `require_jump_host` | A host with no jump host (own or inherited from its group) won't connect. Applies to terminal, SFTP, port forwards and ping. Telnet is refused. |
| Block export | `block_export` | Host export (ssh_config, CSV) of a team vault is refused. |
| Limit port forwards | `restrict_forwards` + `forward_allow_list` | Forwards over team hosts only reach listed `host:port` destinations: the local and dynamic (SOCKS, per request) destination, and the local target of remote forwards. An empty list allows none. |

List entries: `host:port`; host is a name, an IPv4 address, a bracketed IPv6 address or `*`;
port is 1–65535 or `*`. Lowercased, deduplicated, at most 50. Matching is exact on host (case-
insensitive, addresses compared parsed) and port; no DNS resolution, no subdomain wildcards.

## Server (shetu-server)

- `teams` gets `keys_only`, `require_jump_host`, `block_export`, `restrict_forwards` (bool) and
  `forward_allow_list` (text, one entry per line).
- `PATCH /teams/:id` accepts the four bools and `forward_allow_list` (validated by
  `policy.ParseForwardList`, 400 `VALIDATION_ERROR`). Sending a list alone turns the restriction
  on; `restrict_forwards: false` lifts it and keeps the list. Only real changes are written and
  audited: `keys_only=on|off`, `require_jump_host=on|off`, `block_export=on|off`,
  `forwards=<n>|off`.
- Team sync sends the bools to every member, and `forward_allow_list` to members while restricted
  and to owners and admins always (so turning the limit back on shows the list it restores).

## App (shetu-client)

- `team_records` and `TeamWire` carry the five values. `team_rules_for_vault(db, vault_id)`
  combines every cached row for the vault's team (several signed-in accounts): flags OR-ed, and
  a destination must match every restricting row's list.
- `resolve_saved_route_as` (terminal, SFTP, forwards, ping): require-jump check; sets
  `SshConfig.keys_only` on target and hops and drops their saved passwords. `ssh_auth::try_login`
  never prompts for a password when `keys_only`, and stops with "authentication rejected (team
  policy: key sign-in only)" unless a key was accepted as one step of several.
- `connect_telnet` refuses team hosts under keys-only or require-jump.
- `export()` refuses a vault whose team blocks export.
- Forward runtime checks destinations (local: before opening; dynamic: per SOCKS request, reply
  "not allowed by ruleset"; remote: before connecting to the local target).
- Errors are plain strings containing "Team policy:", so they reach the terminal, SFTP toast and
  forward status unchanged; forwards and transfers treat them as permanent (no retry loop).
- Settings → Teams → policy: managers get three switches and a "Limit port forwards" switch with
  a destination list (same pattern as allowed IPs). Members see which rules are on. Activity log
  labels the new details.

## Known limits

- App-enforced only: a modified app, or anyone with the decrypted host data, can ignore them.
- Applies to saved hosts in team vaults; quick-connect to an address typed by hand is not covered.
- Rules arrive with team sync; an offline device keeps the last rules it saw. A terminal or
  forward that is already connected keeps running under the rules it started with until it
  reconnects.
- `export_revoked_team_edits` (recovering your own unsynced edits after removal) is not blocked.

## Approaches considered

1. **Server-enforced** — impossible: the server never sees host data.
2. **UI-only checks** (hide buttons) — bypassed by palette, shortcuts and auto-start; rejected.
3. **Rust choke points** (chosen) — every saved-host connection already goes through
   `resolve_saved_route_as`; export and forwards have single entry points.
