# Proxies for SSH connections — design

Date: 2026-11-30 · Status: approved pending review · Gap doc row: "HTTP/SOCKS proxy + ProxyCommand" (connections
phase, item 2)

## Why

Some hosts are only reachable through a proxy: a corporate SOCKS or HTTP proxy, or a command
such as `cloudflared access ssh --hostname %h` or `aws ssm start-session`. Termius and OpenSSH
users expect to set this once and have every connection to those hosts use it. Shetu today opens
a plain TCP connection for every SSH host and has no way to reach such hosts.

## Decisions (from the brainstorm)

- **Kinds:** SOCKS5, HTTP CONNECT and ProxyCommand. A ProxyCommand runs only after **this
  device** approves that exact command; a changed command asks again. (Hosts sync, so a command
  set by a teammate in a shared team vault would otherwise run on every member's machine.)
- **Setup:** saved proxies (a Proxies list, like identities), picked by hosts and groups. Hosts
  inherit their group's proxy, the nearest group wins, like other connection options.
- **Scope:** SSH only: terminals, file panes (SFTP) and transfers, port forwards, ping and OS
  detection. Storage accounts (S3, WebDAV, FTP) and the Shetu sync server keep connecting
  directly.
- **Sync:** a new synced `proxies` table on the server and client, modelled on
  `storage_accounts` (server commit `04ac433`). Server change required.

## Goals

- Pick a saved proxy on a host or group; every SSH connection to that host goes through it.
- A proxy works together with jump chains. A host's proxy means "how to reach this host": the
  first TCP connection uses the **first hop's own** effective proxy (the host itself when it has
  no jumps, else its first jump host). The destination's proxy only matters when it's reached
  directly. Same as OpenSSH. *(Decided after the builder check.)*
- Proxy secrets (passwords) are encrypted at rest and stay in Rust, like other credentials.
- A ProxyCommand never runs without this device's approval of the exact command text.

## Non-goals

- Proxies for storage accounts, the Shetu sync server, update checks or any HTTP traffic.
- SOCKS4/4a, HTTPS-to-proxy (TLS to the proxy itself), NTLM/Kerberos proxy auth, PAC files,
  system proxy auto-detection.
- A different proxy per jump hop (only the first connection is proxied).
- Exporting SOCKS/HTTP proxies to ssh_config (no portable directive exists).

## Anti-goals (a failure even if it works)

- **Silently connecting without the proxy.** A host whose proxy is deleted, unreadable, in
  another vault or refused must fail, naming the proxy; never fall back to a direct connection.
- **Running a command the user hasn't approved on this device**, including from background
  work (ping, OS detection, port-forward auto-start).
- Showing or logging proxy passwords in the web layer.

## Data model

### Proxy record (`proxies` table)

Plain columns as `storage_accounts`: `id`, `vault_id`, `name`, `sort_order`, revision and
timestamps, `data` (encrypted). Encrypted payload:

```json
{ "kind": "socks5" | "http" | "command",
  "host": "proxy.corp", "port": 1080,          // socks5/http
  "username": "u", "password": "p",            // optional, socks5/http
  "command": "cloudflared access ssh --hostname %h" }  // command only
```

- Defaults: SOCKS5 port 1080, HTTP port 8080.
- `command` substitutions: `%h` target host, `%p` target port, `%r` remote username, `%%` a
  literal `%`. The target is the first hop (the host, or its first jump host).

### Host and group payloads

`proxy` field, same shape as `startup`:

- absent / `null`: inherit (host from its groups, group from its parent);
- `{ "none": true }`: no proxy (overrides an inherited one);
- `{ "id": "<proxy id>" }`: use this saved proxy.

### Device-local approvals

`proxyCommandApprovals` in the device settings store (next to `agentForwardingDecisions`):
`{ [proxyId]: "<exact approved command text>" }`. Not synced. An approval matches only if the
stored text equals the proxy's current command exactly.

## How a connection uses it

1. `resolve_saved_route` resolves the effective proxy **of the first hop** (the destination when
   it has no jumps, else the first jump host): that host's own `proxy` → its nearest group with a
   `proxy` → none. A broken group walk fails the route (same rule as jump chains). The resolved
   proxy is part of `SavedRoute`. Later hops and the destination behind jumps are reached over SSH
   channels; their proxies are not used on that route.
2. A proxy id that is missing, deleted, unreadable or in another vault fails with
   `Proxy "<name or id>" is unavailable`.
3. The first connection (host, or first jump host) opens through the proxy:
   - **SOCKS5:** RFC 1928 CONNECT with the target as a **domain name** (the proxy resolves it,
     so internal names work); username/password auth (RFC 1929) when set, else no-auth.
   - **HTTP:** `CONNECT host:port HTTP/1.1` with `Proxy-Authorization: Basic …` when set; any
     non-2xx status fails with the status line.
   - **Command:** spawned with the platform shell (`sh -c` / `cmd /C`), its stdin/stdout used as
     the SSH byte stream, stderr captured; if it exits before the SSH handshake completes, the
     error shows the last stderr lines.
   The resulting stream goes to `russh::client::connect_stream`, so host-key checks, login
   prompts and jump hops work unchanged.
4. SOCKS/HTTP: the proxy step has the connect timeout of the first hop. Command: the timeout
   starts only when the command's stdout yields its first byte, so a browser sign-in (cloudflared,
   AWS SSM) can take as long as it needs; the user can still cancel. *(My call.)* Errors are
   prefixed `Proxy "<name>":` so the user can tell a proxy failure from a host failure.
5. Ping through a SOCKS/HTTP proxy reports reachable when the proxy's CONNECT succeeds (and the
   SSH handshake when there are jump hosts, as today). **Ping and OS detection never run a command
   proxy**, approved or not: each ping would start the command (and maybe a browser sign-in).
   Ping reports "not checked" for such hosts; OS detection is skipped. *(My call.)*

## ProxyCommand approval

- **Rust is the authority.** The web sends the whole `proxyCommandApprovals` map to Rust at
  startup and whenever it changes (like `set_ssh_defaults` / `set_trust_new_hosts`). Every
  connection Rust makes (including transfer and port-forward reconnects it starts itself) runs a
  command only if the approval for that proxy id equals the resolved command exactly, else fails
  with `Proxy "<name>": command not approved on this device`. *(My call, after the builder
  check: passing the command per connect would break reconnects Rust starts on its own.)*
- Before an interactive connect (terminal, file pane, transfer, manual port-forward start), the
  web asks Rust for the first hop's effective proxy. For a command proxy whose current command
  isn't approved on this device, a dialog shows the host, the proxy name and the **exact
  command**, with *Run and connect* / *Cancel*. Approving records it in `proxyCommandApprovals`
  (and so in Rust) before the connect starts.
- Background work never prompts: auto-started port forwards and reconnects use an existing
  approval or fail with the message above; ping and OS detection skip command proxies.
- The proxy form shows a notice on command proxies: "Each device asks before running this
  command."

## UI

- **Keys page → Proxies section** (next to identities): list with name and `kind · host:port`
  (or the command, truncated); add/edit/delete. Form: name, kind (SOCKS5 / HTTP / Command),
  host, port, username, password (Rust-side like other passwords) — or a command field for
  Command, with the `%h %p %r` help line.
- **Host form → Connection card → Proxy:** *From group* (with an inherited line like `From group
  "Prod": corp-socks`), *No proxy*, each saved proxy, *+ New proxy*.
- **Group form → Connection card → Proxy:** *Inherit from parent*, *No proxy*, each saved
  proxy, *+ New proxy*.
- **Deleting a proxy** in use: the confirm dialog says how many hosts/groups use it; those
  then fail to connect (anti-goal: no silent direct fallback) until changed.
- Connection errors and the auth/host-key dialogs need no change beyond the `Proxy "<name>":`
  error prefix.

## Import and export

- **ssh_config import:** a host's `ProxyCommand` becomes a saved command proxy (one per distinct
  command text, named after the command's first word, e.g. "cloudflared"), picked by that host.
  `ProxyCommand none` maps to `{ none: true }`. Imported command proxies still need approval on
  first use. A host with both `ProxyJump` and `ProxyCommand` keeps the jump chain and notes the
  ProxyCommand as not imported (OpenSSH uses whichever comes first; we don't guess).
- Other importers: unchanged (SecureCRT keeps skipping proxied sessions with its note).
- **ssh_config export:** each host's own effective proxy goes on its own block, which matches the
  first-hop rule: a command proxy is written as `ProxyCommand <command>` (also on a `.no-jump`
  alias block, which reaches that host directly through its proxy). A host that has both a jump
  chain and a command proxy keeps only `ProxyJump` on its block (OpenSSH would take the first one
  given; its proxy isn't used on that route anyway). SOCKS/HTTP proxies are written as a comment
  `# proxy: <name> (kind host:port, not exported)`. CSV export: unchanged.

## Server

A `proxies` table modelled on `storage_accounts`: model, AutoMigrate registration, timestamps,
sync handler type list and validation, team-key rotation, vault delete and purge, with the same
tests as `04ac433`.

## Older clients

Not handled: the app isn't published, so no older client syncs these rows (same call as for
jump chains).

## Approaches considered

| Approach | Trade-off | Picked |
|---|---|---|
| New synced `proxies` table | Server PR; clean model, team vaults share proxies | **Yes** |
| Store proxies as `storage_accounts` rows (`provider: proxy`) | No server change; every storage list must filter them out; tangled concepts | No |
| Device-only proxies | No server change; synced hosts lose their proxy on other devices | No |
| Proxy fields typed into each host/group (no saved list) | Fewer screens; same proxy retyped and edited in many places | No (user chose saved proxies) |

## Left to the builder

- Module layout (`proxy.rs` for the three dialers is the obvious home), SOCKS5/HTTP client code
  (small; hand-written is fine — no new dependency needed for these), process handling for the
  command (kill on drop, stderr ring buffer).
- Where the web asks for approval (one helper used by terminal, file pane, transfer and forward
  start paths), and the exact copy.
- Tests: in-test SOCKS5 (with and without auth) and HTTP CONNECT servers; a command proxy test
  using a relay that exists in CI; route resolution (own, inherited, `none`, missing/deleted/
  cross-vault proxy fails); approval mismatch refused; ping/OS detection skip unapproved commands;
  import/export of ProxyCommand; server model/sync/rotation/purge tests as `04ac433`.
- **Manual merge checklist:** a real SOCKS5 proxy (e.g. `ssh -D` on another machine), an HTTP
  proxy (e.g. squid/tinyproxy), a `cloudflared` or `ssh -W` ProxyCommand; each with a terminal, a
  file pane and a port forward; a proxied host with a jump chain; approval prompt on a second
  device.
