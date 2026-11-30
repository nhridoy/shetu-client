# Jump-Host Chains Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hosts and groups route through an ordered chain of saved jump hosts, for every kind of connection.

**Architecture:** `ssh_route` resolves a host's effective `jumpChain` (own, legacy `jumpHostId`, or inherited from groups) into a `SavedRoute` with N jump hops, and `connect_saved_route` opens them in order, each over a `direct-tcpip` channel from the previous one, keeping every handle alive. Callers (terminal, ping/OS probe, SFTP, port forwards; transfers go through SFTP) pass a per-hop handler factory instead of one bastion handler. The web forms edit the chain with one shared editor; imports and export carry chains.

**Tech Stack:** Rust (Tauri v2, russh), React 19, zustand, vitest.

**Spec:** `docs/superpowers/specs/2026-11-30-jump-chains-design.md`

## Global Constraints

- Payload field: `jumpChain: string[] | null` on hosts and groups (absent/`null` = inherit, `[]` = no jump host). Legacy `jumpHostId: "<id>"` reads as `[id]`; legacy `jumpHostId: null` reads as inherit. Saving a host writes `jumpChain` and drops `jumpHostId`.
- At most **8** hops. No host twice; a host's own chain may not contain it; every hop in the target's vault, not deleted, readable.
- An **inherited** chain containing the host uses only the hops before it.
- A broken inheritance walk (deleted/unreadable/other-vault group before a chain is found) or a missing hop fails the route; it never connects around the chain. Credential inheritance is unchanged.
- Each hop: its own saved `SshConfig`, host-key check and prompts; its own chain is ignored.
- Hop label copy: `Jump {i} of {n}` (1-based). Errors: `Jump {i} of {n} ({name}): {message}`.
- No server change. `rustfmt --edition 2021` on touched files only (never `cargo fmt`, never `lib.rs`); `biome check --write` on touched files only.

## Review Focus

- A jump host deleted (or moved to another vault) after being put in a chain: connecting fails naming that hop (Task 1 test `a_deleted_hop_fails_the_route`).
- A group's chain whose hosts include the jump boxes themselves: the bastion connects directly, jump2 via the bastion (Task 1 test `inherited_chain_stops_before_the_host`).
- The middle hop refuses (auth or connect): the error names hop 2 and nothing connects past it (Task 2 test `a_failing_middle_hop_is_named`).
- Every hop's connection stays open for the whole session: dropping the route closes them all (Task 2 test `the_route_keeps_every_hop_open`).
- An import whose hop is itself behind a jump host: flattened in OpenSSH order, loops refused (Task 5 test `nested_proxy_jumps_flatten`).

---

### Task 1: Resolve a host's effective chain

**Files:**
- Modify: `src-tauri/src/ssh_route.rs` (`SavedRoute`, `resolve_saved_route_as`, new `effective_jump_chain`), `src-tauri/src/host_inherit.rs` (new `group_walk`)
- Test: `src-tauri/src/ssh_route.rs` tests module

**Interfaces:**
- Produces:
  - `pub struct RouteJump { pub id: String, pub name: String, pub config: SshConfig }`
  - `SavedRoute { target_id: String, target: SshConfig, jumps: Vec<RouteJump> }` (replaces `bastion_id`/`bastion`)
  - `pub fn effective_jump_chain(db: &LocalDb, crypto: &CryptoState, host_id: &str) -> Result<Vec<String>, String>` — hop ids after all rules; used by Task 3's export.
  - `host_inherit::group_walk(db, crypto, host_vault, group_id) -> (Vec<GroupLayer>, Option<String>)` — the second value names the group where the walk stopped early (`None` when it reached the root); `group_chain` becomes `group_walk(..).0`.

- [ ] **Step 1: Write the failing tests** (reuse the module's db/crypto fixtures and host/group row helpers):
  - `own_chain_resolves_in_order`: host `t` with `jumpChain: ["a","b"]` → `route.jumps` ids `["a","b"]`, configs for `a` then `b`.
  - `legacy_jump_host_id_is_a_one_hop_chain`: `jumpHostId: "a"` → `["a"]`; `jumpHostId: null` with a group chain `["a"]` → `["a"]` (inherit).
  - `group_chain_is_inherited_and_empty_list_opts_out`: group `g` `jumpChain: ["a"]`; host in `g` without a chain → `["a"]`; host with `jumpChain: []` → `[]`; nearest group wins over its parent.
  - `inherited_chain_stops_before_the_host`: group `["bastion","jump2"]` with `bastion`, `jump2`, `web` in it → `bastion` → `[]`, `jump2` → `["bastion"]`, `web` → `["bastion","jump2"]`.
  - `own_chain_rules`: own chain containing itself, a repeat, 9 hops → `Err` each.
  - `a_deleted_hop_fails_the_route`: hop deleted, or in another vault → `Err` containing the hop's position (`Jump 1 of 1`).
  - `a_broken_group_walk_fails_the_route`: host in group `child` whose parent `p` (holding the chain) is deleted/unreadable → `Err` naming the group; with no chain anywhere and an intact walk → `Ok([])`.
  - Existing single-bastion tests updated to the new fields; the old "bastion cannot use another jump host" assertion is removed (a hop's own chain is ignored).
- [ ] **Step 2: Run and see them fail.** `cargo test --lib ssh_route` (from `src-tauri`) → compile errors, then assertion failures.
- [ ] **Step 3: Implement.** Reading order: host `jumpChain` (array) → host `jumpHostId` (string) → else inherit through `group_walk` (first group whose `jumpChain` is an array; a stop before one is found is the broken-walk error). Then apply the Global Constraints rules; load each hop with `ssh::load_host_config` and wrap errors as `Jump {i} of {n} ({name}): {e}`.
- [ ] **Step 4: Run and see them pass.** `cargo test --lib ssh_route host_inherit` → PASS.
- [ ] **Step 5: Commit** `feat(ssh): resolve jump-host chains from hosts, groups and legacy jump hosts`

### Task 2: Connect through every hop

**Files:**
- Modify: `src-tauri/src/ssh_route.rs` (`RouteHop`, `RouteConnection`, `connect_saved_route`), `src-tauri/src/ssh.rs` (terminal connect, `ping`/`ping_failure`, `probe_os_saved`, `auth_prompt_payload`), `src-tauri/src/sftp.rs` (`SftpSession`), `src-tauri/src/forwarding/runtime.rs`
- Test: `src-tauri/src/ssh_route.rs` tests module, `src-tauri/src/ssh.rs` tests

**Interfaces:**
- Consumes: Task 1's `SavedRoute { jumps }`.
- Produces:
  - `enum RouteHop { Jump { index: u8, count: u8 }, Target }` serialized as `"jump"` / `"target"`; `RouteHop::label(&self) -> Option<String>` → `Some("Jump 2 of 3")` for jumps.
  - `RouteConnection { target: Handle<SshHandler>, jumps: Vec<Handle<SshHandler>> }`; `SftpSession.jump_handles: Vec<Handle<SshHandler>>` (replaces `bastion_handle`).
  - `connect_saved_route(route: &SavedRoute, target_handler: SshHandler, jump_handler: impl Fn(&SshConfig) -> SshHandler, progress: Option<(&AppHandle, &str)>) -> Result<RouteConnection, RouteError>`; each jump handler gets `.at_hop(RouteHop::Jump { index, count })`.
  - Auth-prompt payload gains `"hopLabel": Option<String>`; `ping_failure` for a refused jump key returns `"{label}: host key not trusted"`.

- [ ] **Step 1: Write the failing tests:**
  - `connects_through_two_jump_hosts`: extend the existing in-test bastion server (`TestBastion`, accepting `direct-tcpip`) to run twice (jump1, jump2) plus an echo target; build a `SavedRoute` with two jumps and connect → bytes echo from the target (use the existing `direct_tcp_channel_carries_bytes_through_bastion` setup as the pattern).
  - `a_failing_middle_hop_is_named`: jump2 rejects `direct-tcpip` (or isn't listening) → `RouteError { hop: Jump { index: 2, count: 2 }, .. }` and its message starts with `Jump 2 of 2`.
  - `the_route_keeps_every_hop_open`: after connecting, `connection.jumps.len() == 2`; dropping the connection closes both hop sessions (the test servers see EOF).
  - `hop_labels`: `RouteHop::Jump{index:2,count:3}.label() == Some("Jump 2 of 3")`, `Target.label() == None`; serde gives `"jump"`/`"target"`.
  - Update `ping_reports_reachable_only_when_the_destination_key_is_untrusted` and the auth-prompt payload test to the new hop shape and `hopLabel`.
- [ ] **Step 2: Run and see them fail.** `cargo test --lib ssh_route ssh::tests` → compile errors / failures.
- [ ] **Step 3: Implement.** Hop 1 via `ssh::connect_authenticated`, each next hop and the target via `open_target_channel` from the previous handle + `ssh::authenticate_over_stream`, with the existing per-hop connect timeout that pauses during prompts. Update the four callers to pass `|cfg| SshHandler::new(cfg.host.clone(), cfg.port, …)` with their current flags (`with_prompts`, `require_known_host`), and to keep `connection.jumps` alive where they kept `bastion`.
- [ ] **Step 4: Run and see them pass.** `cargo test --lib` and `cargo clippy --lib --tests` (no new warnings in touched files).
- [ ] **Step 5: Commit** `feat(ssh): connect through any number of jump hosts`

### Task 3: Inherited chain for the form, chains in export

**Files:**
- Modify: `src-tauri/src/host_inherit.rs` (`defaults` / `inherited_host_defaults`), `src-tauri/src/export.rs`
- Test: those modules' tests

**Interfaces:**
- Consumes: Task 1's `effective_jump_chain`, `group_walk`.
- Produces: `inherited_host_defaults` adds `"jumpChain": string[]` and `"jumpChainFrom": string` (group name) when a group sets one (`jumpChain: []` from a group is reported too, as "no jump host from <group>"). Export's `jump` becomes the effective chain's aliases joined by `,`.

- [ ] **Step 1: Write the failing tests:** `defaults_report_the_group_chain` (`jumpChain` + `jumpChainFrom`, nearest group wins); `export_writes_effective_chains` (own `["a","b"]` → `ProxyJump a,b`; inherited chain exported too; every hop's own block included).
- [ ] **Step 2: Run and see them fail.** `cargo test --lib host_inherit export`.
- [ ] **Step 3: Implement**; keep export's unsafe-alias refusal and its "outside hop must have a block" rule for every hop in the chain.
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** `feat(hosts): report inherited jump chains, export ProxyJump chains`

### Task 4: Jump chains in the host and group forms

**Files:**
- Create: `src/components/hosts/forms/JumpChainEditor.tsx`
- Modify: `src/components/hosts/forms/HostForm.tsx`, `src/components/hosts/forms/GroupForm.tsx`, `src/lib/schema/hosts/hostFormSchema.ts`, `src/stores/hosts/hostStore.ts` (and the group store/payload type), `src/components/connection/AuthPromptDialog.tsx`
- Test: `src/components/hosts/forms/JumpChainEditor.test.tsx`, existing HostForm/GroupForm/AuthPromptDialog tests

**Interfaces:**
- Consumes: Task 3's `jumpChain`/`jumpChainFrom` in `inherited_host_defaults`; Task 2's `"jump"`/`hopLabel` prompt payload.
- Produces: `JumpChainEditor({ value: string[]; onChange(v: string[]): void; candidates: { id: string; name: string }[] })` — ordered list with add (select), remove, move up/down, no repeats; a route preview `You → a → b → <target label>`. Forms use a mode `"inherit" | "custom" | "none"`; save maps to `jumpChain: null | string[] | []` and never writes `jumpHostId`.

- [ ] **Step 1: Write the failing tests:**
  - Editor: adds two hops in order, moves the second up, removes one; a candidate already in the list isn't offered again; preview text `You → bastion → jump2 → this host`.
  - HostForm: a host in a group with an inherited chain shows `From group "Production": bastion → jump2` selected by default; choosing "No jump host" saves `jumpChain: []`; "Custom" saves the list; an existing `jumpHostId: "a"` host opens as Custom `[a]`; candidates exclude the host itself and include hosts that have their own chains.
  - GroupForm: Inherit / Custom / None save `jumpChain: null | [...] | []`.
  - AuthPromptDialog: a `hop: "jump"` prompt with `hopLabel: "Jump 2 of 3"` shows that label; target-only behaviour unchanged.
- [ ] **Step 2: Run and see them fail.** `bunx vitest run src/components/hosts src/components/connection`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass**; `bunx vitest run`, `bunx tsc --noEmit -p .`.
- [ ] **Step 5: Commit** `feat(hosts): edit jump chains on hosts and groups`

### Task 5: Imports keep chains

**Files:**
- Modify: `src/lib/import/hostImport.ts`, `src/components/hosts/modals/ImportModal.tsx`; Rust importers only if a chain is lost before it reaches `hostImport` (iTerm2/ssh_config already pass `jump` as written)
- Test: `src/lib/import/hostImport.test.ts`, `src/components/hosts/modals/ImportModal.test.tsx`

**Interfaces:**
- Produces: import rows carry `jumpChainAliases: string[] | null` (replacing `jumpAlias`); saving resolves each to a host id and writes `jumpChain`; hosts are created in dependency order (a host after every hop of its chain).

- [ ] **Step 1: Write the failing tests:**
  - `proxy_jump_chain_imports_in_order`: `ProxyJump a,b` with `a`, `b` in the file → `jumpChain` `[id(a), id(b)]`.
  - `nested_proxy_jumps_flatten`: `Host a / ProxyJump x`, `Host web / ProxyJump a,b` → web `[x, a, b]`; a loop (`a → b → a`) or more than 8 hops → no chain and a note.
  - `a_missing_hop_is_noted`: `ProxyJump a,zz` with `zz` nowhere → no chain, note `Jump host zz isn't in <source> or Shetu`.
  - Existing hops matched by alias in Shetu are used; the old "Jump chains aren't supported" note no longer appears.
  - ImportModal preview shows `· via a → b`.
- [ ] **Step 2: Run and see them fail.** `bunx vitest run src/lib/import src/components/hosts/modals`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass**; `bunx vitest run`, `bunx tsc --noEmit -p .`; update `docs/analysis/2026-11-14-termoso-gap-analysis.md` (jump-host chains — done).
- [ ] **Step 5: Commit** `feat(import): keep ProxyJump chains on import`
