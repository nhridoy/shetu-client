# Jump-host chains — design

Connections phase, item 1 of the termoso gap analysis (`docs/analysis/2026-11-14-termoso-gap-analysis.md`).

## Intent

Many servers sit behind more than one gateway: a public bastion, then an internal jump box, then
the host. Termius calls this a host chain; OpenSSH writes it as `ProxyJump a,b`. Shetu today allows
one jump host per host, and a jump host can't have its own, so these servers can't be reached, and
imports drop chains with "Jump chains aren't supported". Chains let a host (or a whole group) route
through any number of saved hosts, in order.

## Goals

- **A host's route is an ordered list of jump hosts** (first hop first), then the host itself.
- **Groups can set a chain** that their hosts and subgroups inherit, like credentials and
  connection options already are. A host can set its own chain or say "no jump host".
- **Every place that connects uses it:** terminals, file panes (SFTP), port forwards, file
  transfers, and the host connection test/ping.
- **Each hop is a real SSH login:** host-key check (first-contact prompt, changed-key refusal),
  the hop's own credentials and options, login prompts (keyboard-interactive, passwords, agent)
  labelled with the hop.
- **Errors name the hop** that failed ("Jump 2 of 3 (jump2): authentication failed").
- **Imports keep chains** (ssh_config `ProxyJump a,b` and iTerm2) when every hop exists in the
  import or in Shetu; **export** writes `ProxyJump a,b`.

## Non-goals

- HTTP/SOCKS proxies and ProxyCommand (the next connections item).
- Hops that aren't saved hosts (ad-hoc `user@host:port` in a chain).
- A hop's own chain stacking under the route: each hop is reached directly from the previous one.
- Per-route overrides of a hop's settings (a hop always uses its own saved host settings).

## Anti-goals

- **Never skip a hop's host-key check** or trust a key silently because it's "only a jump host".
- **Never connect around the chain:** if a hop can't be reached, the connection fails; it never
  falls back to a shorter route or a direct connection.
- **No secrets in the route display, logs or errors** (names and addresses only, as today).

## Decisions (from the conversation)

| Topic | Decision |
|---|---|
| Model | An ordered list per host (Termius host chain / `ProxyJump a,b`). Rejected: nested jump hosts (a chain spread across hosts). |
| Groups | Groups can set a chain; hosts inherit it unless they set their own or choose "no jump host". |

## Approaches considered

- **Generalise the existing route to N hops (chosen).** `ssh_route` already opens one jump host and a
  `direct-tcpip` channel through it; the same step repeats per hop, keeping every hop's connection
  alive for the session.
- **Run the system `ssh -J`.** Rejected: bypasses the app's own credentials, prompts, host keys and
  sync; needs a local OpenSSH.
- **Nested jump hosts** (a jump host's own jump host goes first). Rejected in the conversation.

## Design

### 1. Data

- Host and group payloads (encrypted, synced) gain `jumpChain: string[] | null` — host IDs, first hop
  first.
  - **Absent / `null`:** inherit (a host from its groups; a group from its parent).
  - **`[]`:** explicitly no jump host (overrides an inherited chain).
  - **Non-empty:** this chain.
- **Legacy `jumpHostId`** (one id): read as `[id]` when `jumpChain` is absent. A legacy
  `jumpHostId: null` (what "Direct connection" saved) reads as **inherit**, like an absent
  `jumpChain`. *(My call: no group has a chain yet, so nothing changes until someone sets one, and
  "No jump host" is there to opt out.)* Saving a host writes `jumpChain` and removes `jumpHostId`.
  *(My call: the app isn't published, so no old-client fallback, as agreed for earlier features.)*
- No server change.

### 2. Resolving a route

- The effective chain: the host's own `jumpChain` (or legacy `jumpHostId`), else the nearest group's
  (the existing nearest-group-wins inheritance in `host_inherit.rs`).
- **An inherited chain that contains the host itself** uses only the hops before it. With
  "Production" set to `[bastion, jump2]`, the bastion connects directly, jump2 goes through the
  bastion, and every other host in the group goes through both. *(My call: the usual setup puts the
  jump boxes in the same group as the servers; this makes it work without overriding each jump box,
  and matches what OpenSSH users expect.)* A host's **own** chain containing itself is an error.
- **A broken inheritance path fails the route** instead of falling through: if the group walk stops
  early (a deleted, unreadable or other-vault group) before it finds a chain, or a group's chain
  names a deleted or unreadable hop, connecting fails with an error naming the group or hop. This
  applies to the chain only; credential inheritance keeps its current behaviour. *(My call, from the
  "never connect around the chain" anti-goal.)*
- **Rules** (a violation is an error naming the problem, never a silently shortened route):
  - at most **8** hops *(my call)*;
  - no host twice in a chain, and the target not in its own chain;
  - every hop exists, isn't deleted, and is in the target's vault;
  - each hop's own chain is ignored (the hop is connected directly from the previous hop).
- Each hop's `SshConfig` is loaded as the hop host's own (with its own inheritance), exactly as the
  single jump host is today.

### 3. Connecting

- The route is a list: hop 1 is connected over TCP; each next hop (and finally the target) over a
  `direct-tcpip` channel from the previous hop. All hop handles stay alive as long as the target
  session (terminal, SFTP pane, forward, transfer worker) uses it, and are dropped with it.
- Timeouts: each hop gets the connect timeout as today, not counting time spent in a login prompt
  (as the current bastion path does).
- **Hop identity in prompts and errors:** replaces today's `Bastion`/`Target` with the hop's
  position and name (`Jump 2 of 3 · jump2`, or the target). The auth-prompt dialog, the host-key
  dialog and the error messages show it.
- Host keys: each hop is checked against known hosts for its own address and port, with the
  first-contact prompt as today.

### 4. UI

- **Host form → "Jump hosts":**
  - *From group "<name>": a → b* (shown when a group sets a chain; default for new hosts in it)
  - *Custom:* an ordered list of saved hosts (add, remove, move up/down), no repeats, not the host
    itself
  - *No jump host*
  - A route preview: `You → a → b → this host`.
- **Group form → "Jump hosts":** *Inherit from parent* / *Custom list* / *No jump host*, same list
  editor.
- The host picker for hops lists hosts in the same vault (not the host being edited).
- Host cards / details may show the route preview *(builder's call where)*.

### 5. Imports and export

- `hostImport.ts` maps a chain (`a,b` in ssh_config and iTerm2) to `jumpChain` when every hop resolves
  to an imported or existing host; otherwise the host imports without a jump host and the summary
  says which hop was missing. The "Jump chains aren't supported" note goes away.
- **Nested routes on import are flattened** as OpenSSH would follow them: with `Host a` /
  `ProxyJump x` and `Host web` / `ProxyJump a,b`, web imports as `[x, a, b]` (loops and more than 8
  hops are refused with a note). *(My call.)*
- ssh_config export writes each host's **effective** chain (inherited included, as port and user
  already are) as `ProxyJump a,b`, aliases as today, refusing unsafe names as today. A hop's own
  block also carries its own effective chain; OpenSSH may stack those differently from Shetu, which
  ignores a hop's own chain. *(Known limit, my call.)*
- CSV import/export (Shetu's own layout; Termius has no chain field) stays without jump hosts.

## Left to the builder

- How `RouteConnection` / `RouteHop` generalise (a `Vec` of handles; hop index + name) and how the
  four callers (terminal, SFTP, forwarding runtime, transfers) adapt.
- Where inheritance code reads `jumpChain` for groups; how the web store and `hostFormSchema` carry it.
- Error copy and the exact prompt labels.
- **Tests:**
  - route resolution: own chain, inherited chain, `[]` override, legacy `jumpHostId`, the rules
    (8 hops, repeats, self, cross-vault, deleted hop);
  - connecting through **two** jump hosts with in-test russh servers (the existing single-bastion
    test server extends to a chain), bytes reaching the target;
  - a failing middle hop reports that hop; no fallback route;
  - forms: list editing, inherited display, "No jump host"; imports and export of chains.
- **Manual merge checklist:** a real two-hop route (e.g. bastion → internal jump → host) for a
  terminal, a file pane, a port forward and a transfer; a first-contact host-key prompt on hop 2.
