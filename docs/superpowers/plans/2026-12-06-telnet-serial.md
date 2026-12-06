# Telnet and Serial Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Telnet and Serial hosts that open in terminal tabs next to SSH hosts, with Telnet login auto-fill, serial line settings and break, and imports that bring both over.

**Architecture:** A host's encrypted payload gains `protocol` (and `serial` settings). One new Rust module, `stream_session.rs`, keeps Telnet and Serial sessions in one map and emits on the existing `ssh-output` event by pane id; `telnet.rs` is a pure, tested protocol state machine and `serial.rs` wraps the `serialport` crate. The web session manager swaps its four Tauri calls by kind and the host form hides SSH-only cards.

**Tech Stack:** Tauri v2, Rust (tokio, `serialport` 4), React 19, zustand, react-hook-form/zod, vitest/happy-dom, biome, bun.

**Spec:** `docs/superpowers/specs/2026-12-06-telnet-serial-design.md`

## Global Constraints

- No server change. New host fields live only in the encrypted payload: `protocol?: "ssh" | "telnet" | "serial"` (absent = SSH) and `serial?: { path, baud, dataBits, parity, stopBits, flow }`.
- Serial defaults: baud `9600`, dataBits `8`, parity `"none"`, stopBits `1`, flow `"none"`. Parity values `"none"|"even"|"odd"|"mark"|"space"`; flow `"none"|"software"|"hardware"`.
- Telnet default port `23`. Terminal type `xterm-256color`. Enter is sent as CR NUL (BINARY is always refused).
- Exact copy:
  - Form note: `Telnet sends your username, password and everything you type unencrypted.`
  - Group route block: `Telnet can't go through a jump host or proxy (set by group "<name>")`
  - Jump through non-SSH: `Jump host "<name>" is a Telnet host` / `Jump host "<name>" is a Serial host`
  - Forward on non-SSH: `"<name>" isn't an SSH host`
  - Missing port: `Serial port <path> not found`; unplug: `Serial port disconnected`
- Auto-fill: each saved value at most once, only at a matching prompt; stops for good when the user types or after 60 s. A Telnet session emits `connected` only once auto-fill is finished.
- Automatic reconnects and restored tabs never open the serial port picker.
- Saving a Telnet/Serial host drops SSH-only payload fields: `privateKey, passphrase, identityId, jumpChain, proxy, keepaliveSecs, forwardAgent, env, startup` (and the plain `key_id` becomes null).
- Formatting: `rustfmt --edition 2021` only on new or previously clean files (never `cargo fmt`, never `lib.rs`, `ssh.rs`, `ssh_route.rs`, `host_inherit.rs`, `export.rs`, `ssh_auth.rs` or importer files); `bunx biome check --write` on touched web files.
- Importer formats come from public docs or sample files only (clean-room; never read termoso/AGPL code).
- Delivery: Tasks 1–6 are PR 1 (Telnet); Tasks 7–9 are PR 2 (Serial). After Task 6, run `git branch feat/telnet` at HEAD.

## Review Focus

- Telnet output that arrives before `connected` (login banner, prompts) shows in the terminal and typing reaches the server — Task 4 test `telnet output before connected is shown and typing is sent`.
- A multi-byte UTF-8 character split across two TCP reads renders as one character, not two `�` — Task 2 test `utf8_split_across_reads_is_kept`.
- An `IAC` byte at the very end of one read, its command in the next — Task 1 test `iac_split_across_reads`.
- Switching a Telnet host back to SSH saves `protocol: "ssh"` and SSH connects again — Task 3 test `switching back to SSH saves protocol ssh`.
- The USB adapter is unplugged mid-session — Task 7 test `closing_the_other_end_disconnects`.

---

## PR 1 — Telnet

### Task 1: Telnet protocol and login auto-fill (pure Rust)

**Files:**
- Create: `src-tauri/src/telnet.rs` (+ `mod telnet;` in `lib.rs`)

**Interfaces:**
- Produces:
  - `pub(crate) struct Telnet` with `pub fn new(cols: u16, rows: u16) -> Self`, `pub fn start(&mut self) -> Vec<u8>` (initial offers: `IAC WILL NAWS`, `IAC WILL TTYPE`), `pub fn receive(&mut self, input: &[u8]) -> (Vec<u8>, Vec<u8>)` (terminal data, reply bytes), `pub fn encode_input(&self, data: &[u8]) -> Vec<u8>`, `pub fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8>` (NAWS subnegotiation only once the server sent `DO NAWS`; else empty).
  - `pub(crate) enum LoginPrompt { Username, Password }`, `pub(crate) fn login_prompt(tail: &str) -> Option<LoginPrompt>`.
  - `pub(crate) struct AutoFill` with `pub fn new(username: Option<String>, password: Option<String>, now: Instant) -> Self`, `pub fn on_output(&mut self, text: &str, now: Instant) -> Option<String>` (value + `"\r"` to send), `pub fn user_typed(&mut self)`, `pub fn finished(&self, now: Instant) -> bool`.

Rules: option codes BINARY 0, ECHO 1, SGA 3, TTYPE 24, NAWS 31. Server `WILL ECHO|SGA` → `DO`; `DO SGA` → `WILL`; `DO NAWS` → (already offered) send NAWS; `DO TTYPE` → (already offered) nothing; `SB TTYPE SEND` → `SB TTYPE IS "xterm-256color" SE`; any other `DO` → `WONT`, other `WILL` → `DONT`. Reply only when an option's state changes (no loops). `IAC IAC` → data `0xFF`; NAWS sizes double a `255` byte; other commands (NOP, GA, …) are dropped. `encode_input`: `0xFF` → `0xFF 0xFF`, `\r` → `\r\0`. `login_prompt`: strip ANSI escapes, then the text after the last `\n` (trimmed of trailing spaces), case-insensitive, ends with `login:`, `username:` or `user name:` → Username; ends with `password:` → Password. `AutoFill` keeps the current line's tail (max 256 chars) across chunks; finished = every saved value sent, or user typed, or 60 s since `new`. No username saved → nothing at the login prompt.

- [ ] **Step 1: Write the failing tests** (in `telnet.rs` `mod tests`; `const IAC: u8 = 255; WILL 251, WONT 252, DO 253, DONT 254, SB 250, SE 240`)

```rust
#[test] fn answers_will_echo_and_sga_with_do() { let mut t = Telnet::new(80, 24);
    let (data, reply) = t.receive(&[IAC, WILL, 1, IAC, WILL, 3]);
    assert!(data.is_empty()); assert_eq!(reply, vec![IAC, DO, 1, IAC, DO, 3]); }
#[test] fn refuses_unknown_options() { let mut t = Telnet::new(80, 24);
    assert_eq!(t.receive(&[IAC, DO, 5, IAC, WILL, 5]).1, vec![IAC, WONT, 5, IAC, DONT, 5]); }
#[test] fn binary_is_refused() { let mut t = Telnet::new(80, 24);
    assert_eq!(t.receive(&[IAC, WILL, 0]).1, vec![IAC, DONT, 0]); }
#[test] fn does_not_repeat_replies() { let mut t = Telnet::new(80, 24);
    t.receive(&[IAC, WILL, 1]); assert!(t.receive(&[IAC, WILL, 1]).1.is_empty()); }
#[test] fn start_offers_naws_and_ttype() {
    assert_eq!(Telnet::new(80, 24).start(), vec![IAC, WILL, 31, IAC, WILL, 24]); }
#[test] fn sends_window_size_after_do_naws_and_on_resize() { let mut t = Telnet::new(80, 24);
    assert!(t.resize(90, 30).is_empty());
    assert_eq!(t.receive(&[IAC, DO, 31]).1, vec![IAC, SB, 31, 0, 90, 0, 30, IAC, SE]);
    assert_eq!(t.resize(100, 40), vec![IAC, SB, 31, 0, 100, 0, 40, IAC, SE]); }
#[test] fn naws_doubles_255() { let mut t = Telnet::new(255, 24);
    assert_eq!(t.receive(&[IAC, DO, 31]).1, vec![IAC, SB, 31, 0, 255, 255, 0, 24, IAC, SE]); }
#[test] fn answers_terminal_type() { let mut t = Telnet::new(80, 24);
    let mut want = vec![IAC, SB, 24, 0]; want.extend(b"xterm-256color"); want.extend([IAC, SE]);
    assert_eq!(t.receive(&[IAC, SB, 24, 1, IAC, SE]).1, want); }
#[test] fn subnegotiation_split_across_reads() { let mut t = Telnet::new(80, 24);
    assert!(t.receive(&[IAC, SB, 24]).1.is_empty()); assert!(!t.receive(&[1, IAC, SE]).1.is_empty()); }
#[test] fn iac_split_across_reads() { let mut t = Telnet::new(80, 24);
    let (d1, _) = t.receive(b"a\xff"); let (d2, r2) = t.receive(&[WILL, 1, b'b']);
    assert_eq!((d1, d2, r2), (b"a".to_vec(), b"b".to_vec(), vec![IAC, DO, 1])); }
#[test] fn strips_commands_and_keeps_data() { let mut t = Telnet::new(80, 24);
    assert_eq!(t.receive(&[b'a', IAC, IAC, b'b', IAC, 241, b'c']).0, b"a\xffbc".to_vec()); }
#[test] fn encodes_input() { let t = Telnet::new(80, 24);
    assert_eq!(t.encode_input(b"ls\r"), b"ls\r\0".to_vec()); assert_eq!(t.encode_input(&[255]), vec![255, 255]); }
#[test] fn finds_login_prompts() {
    assert!(matches!(login_prompt("Ubuntu\r\nlogin: "), Some(LoginPrompt::Username)));
    assert!(matches!(login_prompt("User Name:"), Some(LoginPrompt::Username)));
    assert!(matches!(login_prompt("\x1b[1mUsername:\x1b[0m "), Some(LoginPrompt::Username)));
    assert!(matches!(login_prompt("Password: "), Some(LoginPrompt::Password)));
    assert!(login_prompt("Last login: Mon").is_none()); assert!(login_prompt("password: x").is_none()); }
#[test] fn types_username_then_password_once() { let now = Instant::now();
    let mut a = AutoFill::new(Some("deploy".into()), Some("pw".into()), now);
    assert_eq!(a.on_output("login: ", now).as_deref(), Some("deploy\r"));
    assert!(!a.finished(now)); assert_eq!(a.on_output("\r\nPassword: ", now).as_deref(), Some("pw\r"));
    assert!(a.finished(now)); assert!(a.on_output("\r\nPassword: ", now).is_none()); }
#[test] fn prompt_split_across_chunks() { let now = Instant::now();
    let mut a = AutoFill::new(Some("u".into()), None, now);
    assert!(a.on_output("log", now).is_none()); assert_eq!(a.on_output("in: ", now).as_deref(), Some("u\r")); }
#[test] fn nothing_saved_is_finished_at_once() {
    assert!(AutoFill::new(None, None, Instant::now()).finished(Instant::now())); }
#[test] fn without_username_nothing_is_typed_at_login() { let now = Instant::now();
    let mut a = AutoFill::new(None, Some("pw".into()), now);
    assert!(a.on_output("login: ", now).is_none()); assert_eq!(a.on_output("\nPassword:", now).as_deref(), Some("pw\r")); }
#[test] fn stops_after_user_types() { let now = Instant::now();
    let mut a = AutoFill::new(Some("u".into()), Some("p".into()), now); a.user_typed();
    assert!(a.finished(now)); assert!(a.on_output("login: ", now).is_none()); }
#[test] fn stops_after_60_seconds() { let now = Instant::now();
    let mut a = AutoFill::new(Some("u".into()), None, now); let later = now + Duration::from_secs(61);
    assert!(a.finished(later)); assert!(a.on_output("login: ", later).is_none()); }
```

- [ ] **Step 2:** `cd src-tauri && cargo test --lib -- telnet::` → FAIL (types missing).
- [ ] **Step 3:** Implement `telnet.rs` per the Interfaces and Rules above; `rustfmt --edition 2021 src/telnet.rs`.
- [ ] **Step 4:** `cargo test --lib -- telnet::` → PASS.
- [ ] **Step 5:** Commit `feat(telnet): Telnet option negotiation and login prompt auto-fill`.

### Task 2: Stream sessions and `connect_telnet` (Rust)

**Files:**
- Create: `src-tauri/src/stream_session.rs` (+ `mod`, `.manage(StreamSessions::default())`, commands in `generate_handler!` in `lib.rs`)
- Modify: `src-tauri/src/session_history.rs:105` (allow `"telnet" | "serial"`)
- Modify: `src-tauri/src/host_inherit.rs` (add `pub(crate) fn protocol(payload: &serde_json::Value) -> &str`, `"ssh"` when absent)

**Interfaces:**
- Consumes: Task 1 `Telnet`, `AutoFill`; `ssh_route::effective_jump_chain`, `ssh_route::effective_proxy`, `host_inherit::defaults` (its `jumpChainFrom` / `proxyFrom` group names), `team_keys::decrypt_row_secret`, `ssh_options::connect_timeout(&ssh_options::defaults())`.
- Produces:
  - `#[derive(Default)] pub struct StreamSessions` (pane id → session with an `UnboundedSender<StreamCmd>` and its task handle).
  - `pub(crate) enum StreamCmd { Input(Vec<u8>), Resize(u16, u16), Break, Close }`
  - `pub(crate) enum StreamEvent { Output(String), Connected, Disconnected(Option<String>), Error(String) }` — `connect_*` maps these to `ssh-output` JSON `{sessionId, type: "output"|"connected"|"disconnected"|"error", data}` exactly like the local shell (`lib.rs:1108`).
  - `pub(crate) struct TelnetTarget { pub address: String, pub port: u16, pub username: Option<String>, pub password: Option<String> }`
  - `pub(crate) fn load_telnet_target(db: &LocalDb, crypto: &CryptoState, host_id: &str) -> Result<TelnetTarget, String>` — the host's **own** payload only (no group port/username; port default 23); error `Not a Telnet host` otherwise.
  - `pub(crate) fn route_block(db: &LocalDb, crypto: &CryptoState, host_id: &str) -> Result<Option<String>, String>` — the exact group-route-block message (group name from `defaults`; `this host` when the host itself carries it).
  - `pub(crate) async fn run_telnet<S: AsyncRead + AsyncWrite + Unpin>(stream: S, target: TelnetTarget, cols: u16, rows: u16, cmds: UnboundedReceiver<StreamCmd>, out: impl FnMut(StreamEvent))` — sends `start()`, reads → `receive` → writes replies → decodes UTF-8 keeping an incomplete trailing sequence for the next read → `Output` → `AutoFill::on_output` → writes; emits `Connected` once auto-fill is finished (also checked on a 1 s tick); `Input` → `user_typed()` + `encode_input`; `Resize` → `resize`; EOF → `Disconnected(None)`.
  - Commands: `connect_telnet(app, session_id: String, host_id: String, cols: u16, rows: u16, db, crypto, state) -> Result<(), String>` (checks `route_block` first, then TCP connect with the connect timeout), `stream_input(session_id: String, data: String, state)`, `stream_resize(session_id: String, cols: u16, rows: u16, state)`, `stream_disconnect(session_id: String, state)`.

- [ ] **Step 1: Write the failing tests** (in-test `tokio::net::TcpListener`; collect events with a `Vec` sink; host/group rows via the existing `ssh_route::tests` fixture helpers)

  - `logs_in_with_saved_username_and_password`: server writes `IAC WILL ECHO` + `"login: "`, reads until `"deploy\r\0"`, writes `"Password: "`, reads `"pw\r\0"`, writes `"$ "`. Assert server got both values in order; events contain an `Output` with `login: ` **before** `Connected`; exactly one `Connected`.
  - `connected_at_once_without_saved_login`: target without username/password → first event after connect is `Connected`.
  - `typing_stops_auto_fill`: send `StreamCmd::Input(b"x".into())` before the server prints `login: ` → server receives `x` and never `deploy`.
  - `resize_sends_window_size`: server sends `IAC DO NAWS`, then client gets `Resize(100, 40)` → server reads `IAC SB 31 0 100 0 40 IAC SE`.
  - `utf8_split_across_reads_is_kept`: server writes `"é"` as two separate writes (`0xC3`, then `0xA9`) → concatenated `Output` text is `"é"` with no `'\u{FFFD}'`.
  - `server_close_is_disconnected`: server drops the socket → last event `Disconnected(None)`.
  - `load_telnet_target_does_not_inherit_ssh_settings`: group payload `{port: 2222, username: "g"}`, Telnet host without port/username → `TelnetTarget { port: 23, username: None, .. }`.
  - `group_jump_chain_blocks_telnet` / `group_proxy_blocks_telnet`: group "Lab" with a jump chain / proxy → `route_block` = `Some("Telnet can't go through a jump host or proxy (set by group \"Lab\")")`.
  - `history_accepts_telnet_and_serial` (session_history tests): `start_attempt(..., "telnet", ...)` and `"serial"` succeed; `"ftp"` still errors `invalid connection type`.

- [ ] **Step 2:** `cargo test --lib -- stream_session:: session_history::` → FAIL.
- [ ] **Step 3:** Implement per Interfaces; register commands; `rustfmt --edition 2021 src/stream_session.rs`.
- [ ] **Step 4:** `cargo test --lib -- stream_session:: session_history:: telnet::` → PASS.
- [ ] **Step 5:** Commit `feat(telnet): Telnet terminal sessions with login auto-fill`.

### Task 3: Host model and form for Telnet (web)

**Files:**
- Modify: `src/stores/hosts/hostStore.ts` (`Host`, `HostPayload`, `hostFieldsFromPayload`, `createHost`, `updateHost`, `probeHostOs` calls)
- Modify: `src/lib/schema/hosts/hostFormSchema.ts`, `src/components/hosts/forms/HostForm.tsx`
- Test: `src/components/hosts/forms/HostForm.test.tsx`, `src/stores/hosts/hostStore.test.ts` (create if absent)

**Interfaces:**
- Produces:
  - `Host.protocol?: "ssh" | "telnet" | "serial"`; `export type HostProtocol = NonNullable<Host["protocol"]>`; `export const hostProtocol = (h: Pick<Host, "protocol">): HostProtocol => h.protocol ?? "ssh"` in `hostStore.ts`.
  - Schema field `protocol: z.enum(["ssh", "telnet", "serial"])`, default `"ssh"`.
  - `createHost`/`updateHost` write `protocol` into the payload; for non-SSH, `updateHost` deletes the SSH-only keys listed in Global Constraints from `existing` and sets `keyId: null`, `authType: password ? "password" : "none"`; neither calls `probeHostOs` for non-SSH.
- Form: a Protocol segmented control (SSH / Telnet / Serial — Serial disabled until Task 8) at the top of the Address card. Telnet: port placeholder `23`, Username + Password fields with the exact note; Credentials, Connection, On connect and Environment cards hidden. Changing protocol from `"ssh"` to `"telnet"` sets `password` to `""`. When `fetchInheritedDefaults` reports `jumpChainFrom` or `proxyFrom`, a Telnet host shows the exact group-route-block message (group name from that field). Editing an existing SSH host and switching it away from SSH shows `Other hosts use this as a jump host: <names>.` and/or `It has <n> saved port forward(s).` above Save, then a line `They stop working once it isn't an SSH host.`

- [ ] **Step 1: Write the failing tests**
  - `telnet hides SSH cards and shows the unencrypted note`: choose Telnet → no "Credentials"/"Connection"/"Environment" headings; text contains the exact note.
  - `switching to Telnet clears the saved password`: edit SSH host with password `"s3cret"` → choose Telnet → password input value `""`.
  - `group jump chain warns on a Telnet host`: inherited `{ jumpChainFrom: "Lab" }` → exact message with `"Lab"`.
  - `switching a jump host to Telnet lists its users`: host `h1` in `h2.jumpChain` → choose Telnet → text contains `Other hosts use this as a jump host: h2.`
  - hostStore `updateHost to telnet drops SSH-only fields`: existing payload with `privateKey, jumpChain, env` → saved payload has none of them and `protocol: "telnet"`.
  - hostStore `no OS probe for telnet`: `createHost({protocol: "telnet", …})` doesn't invoke `ping_host_saved`.
  - `switching back to SSH saves protocol ssh`: Telnet host → choose SSH → save → payload `protocol: "ssh"`.
- [ ] **Step 2:** `bunx vitest run src/components/hosts/forms src/stores/hosts` → FAIL.
- [ ] **Step 3:** Implement; `bunx biome check --write` the touched files.
- [ ] **Step 4:** Same command → PASS; `bunx tsc --noEmit -p .` clean.
- [ ] **Step 5:** Commit `feat(hosts): Telnet protocol in the host form`.

### Task 4: Telnet tabs in the session manager (web)

**Files:**
- Modify: `src/lib/terminal/sessionManager.ts`, `src/stores/terminal/terminalStore.ts:44`, `src/lib/terminal/sessionHistory.ts:6`, `src/stores/sessions/sessionStore.ts:11`
- Test: `src/lib/terminal/sessionManager.test.ts` (extend or create)

**Interfaces:**
- Consumes: Task 2 commands `connect_telnet {sessionId, hostId, cols, rows}`, `stream_input {sessionId, data}`, `stream_resize {sessionId, cols, rows}`, `stream_disconnect {sessionId}`; Task 3 `hostProtocol`.
- Produces: `connectionType` unions become `"ssh" | "local" | "telnet" | "serial"` in all four places. `attachSession` resolves `kind = params.connectionType ?? hostProtocol(host)` (host looked up in `useHostStore` by `params.hostId`; default SSH) and passes it on; `connectViaTauri` swaps its connect/input/resize calls for the stream commands when `kind` is telnet (serial comes in Task 8), records history with `kind`, and on `connected` skips `savePendingCredentials`, `autoStartWithTerminal` and `updateHostOs` for non-SSH. Reconnect logic is reused unchanged. `destroySession` calls `stream_disconnect` for telnet/serial.

- [ ] **Step 1: Write the failing tests** (mock `@tauri-apps/api/core` `invoke` and `@tauri-apps/api/event` `listen`, capture the `ssh-output` handler)
  - `a telnet host connects with connect_telnet and types with stream_input`
  - `telnet output before connected is shown and typing is sent`: emit `output "login: "` (no `connected`) → xterm received it; `sendInput` → `stream_input` invoked.
  - `telnet connected doesn't auto-start port forwards`: `connected` → `autoStartWithTerminal` not called.
  - `closing a telnet pane calls stream_disconnect`
  - `telnet history records kind telnet`: `history_start_attempt` called with `connectionType: "telnet"`.
- [ ] **Step 2:** `bunx vitest run src/lib/terminal` → FAIL.
- [ ] **Step 3:** Implement; biome on touched files.
- [ ] **Step 4:** `bunx vitest run src/lib/terminal src/stores/terminal src/components/terminal` → PASS; tsc clean.
- [ ] **Step 5:** Commit `feat(terminal): open Telnet hosts in terminal tabs`.

### Task 5: SSH-only features guarded (web + Rust)

**Files:**
- Modify (web): `src/components/hosts/cards/DraggableHostCard.tsx:83,141-147` (protocol label instead of the hard-coded `SSH`; no ping button for non-SSH), `src/stores/hosts/hostPingStore.ts` (skip non-SSH), `src/components/sftp/**/SftpHostPicker.tsx:26` and `src/lib/editor/editorProvider.ts:53` (SSH hosts only), `src/components/portforwarding/panels/PortForwarding.tsx:48` (non-SSH host → `Port forwards need an SSH host`), `src/components/hosts/forms/HostForm.tsx:240-242` (jump candidates: SSH hosts only)
- Modify (Rust): `src-tauri/src/forwarding/runtime.rs` (`prepare`: non-SSH → `"<name>" isn't an SSH host`), `src-tauri/src/forwarding/mod.rs:112` (`auto_start_forwards` skips non-SSH hosts), `src-tauri/src/ssh_route.rs` (route resolution: a non-SSH jump host → `Jump host "<name>" is a Telnet host` / `… Serial host`; a non-SSH target → `"<name>" isn't an SSH host`)

**Interfaces:**
- Consumes: `host_inherit::protocol` (Task 2), `hostProtocol` (Task 3).

- [ ] **Step 1: Write the failing tests**
  - Rust `ssh_route`: `jump_through_a_telnet_host_is_refused` (exact message), `connecting_ssh_to_a_telnet_host_is_refused`.
  - Rust `forwarding`: `forward_on_a_telnet_host_is_refused` (exact message), `auto_start_skips_telnet_hosts` (returns 0, no `Failed` record).
  - Web: `telnet card shows Telnet and no ping button` (DraggableHostCard), `sftp picker lists only SSH hosts`, `jump candidates exclude telnet hosts` (HostForm), `ping skips telnet hosts` (hostPingStore).
- [ ] **Step 2:** run the named tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `cargo test --lib -- ssh_route:: forwarding::` and `bunx vitest run src/components/hosts src/components/sftp src/stores/hosts` → PASS.
- [ ] **Step 5:** Commit `feat(hosts): keep SSH-only features to SSH hosts`.

### Task 6: Telnet imports and export; PR 1 boundary

**Files:**
- Modify: `src-tauri/src/import/mod.rs:32` (`ImportedHost.protocol: Option<String>`, `None` = SSH), `putty.rs:18-21`, `securecrt.rs:14-17`, `mobaxterm.rs:17-21`, `termius_csv.rs:48-51`, `tabby.rs:54-60`, `src-tauri/src/export.rs:162,238`
- Modify: `src/lib/import/hostImport.ts:15,453` (`protocol` → `createHost`; Telnet hosts import no key, jump or proxy)
- Modify: `docs/analysis/2026-11-14-termoso-gap-analysis.md` (Telnet row → `| Telnet — **done** (2026-12-06, \`feat/telnet\`) | M | med |`)

**Interfaces:**
- Produces: importers emit Telnet sessions as `ImportedHost { protocol: Some("telnet"), port: <their port or 23>, user, .. }`; serial sessions keep today's skip until Task 9. Export: `ssh_config` writes `# Skipped "<name>": Telnet host` (or `Serial host`) instead of a block; CSV header gains a trailing `protocol` column (`ssh`/`telnet`/`serial`), which `termius_csv` already reads.

- [ ] **Step 1: Write the failing tests**
  - `putty_imports_telnet_sessions` (`Protocol=telnet`, `HostName`, `PortNumber=2323`, `UserName`), `securecrt_imports_telnet_sessions` (`Protocol Name` `Telnet`), `mobaxterm_imports_telnet_sessions` (session type per MobaXterm's documented format), `termius_csv_imports_telnet_rows`, `tabby_imports_telnet_profiles`; each asserts `protocol == Some("telnet")`, address, port; putty's `serial` session is still skipped `serial session`.
  - `ssh_config_export_skips_telnet_hosts` (comment line, no `Host` block), `csv_export_round_trips_protocol` (export → `termius_csv` import keeps `telnet`).
  - Web `telnet import creates a telnet host without a key`.
- [ ] **Step 2:** run them → FAIL.
- [ ] **Step 3:** Implement; update the gap doc row.
- [ ] **Step 4:** `cargo test --lib -- import:: export::`, `bunx vitest run src/lib/import` → PASS. Full: `cargo test --lib`, `bunx vitest run` (exit 0), `bunx tsc --noEmit -p .`, `bunx biome lint .` (0 errors).
- [ ] **Step 5:** Commit `feat(import): bring Telnet sessions over; export notes non-SSH hosts`, then `git branch feat/telnet`.

## PR 2 — Serial

### Task 7: Serial sessions (Rust)

**Files:**
- Modify: `src-tauri/Cargo.toml` (`serialport = { version = "4", default-features = false }`)
- Create: `src-tauri/src/serial.rs`
- Modify: `src-tauri/src/stream_session.rs` (`connect_serial`, `stream_break`), `lib.rs` (register)

Note: `default-features = false` drops the `libudev` system library. If `serialport::available_ports()` then lists nothing on Linux, switch to default features and add `libudev-dev` to the apt lines in `.github/workflows/ci.yml:36` and `release.yml:89`; ledger the choice.

**Interfaces:**
- Produces:
  - `pub(crate) struct SerialSettings { pub path: String, pub baud: u32, pub data_bits: u8, pub parity: String, pub stop_bits: u8, pub flow: String }` and `pub(crate) fn serial_settings(payload: &serde_json::Value, path_override: Option<&str>) -> Result<SerialSettings, String>` (Global Constraints defaults).
  - `pub(crate) fn open(settings: &SerialSettings) -> Result<Box<dyn serialport::SerialPort>, String>` — not found → `Serial port <path> not found`; permission denied → OS reason + ` (on Linux, add your user to the dialout group)`; busy → OS reason.
  - `#[tauri::command] pub fn serial_ports() -> Vec<SerialPortView>` with `#[serde(rename_all = "camelCase")] struct SerialPortView { path: String, description: Option<String> }` (USB product name when known).
  - `pub(crate) fn run_serial(port: Box<dyn SerialPort>, cmds: Receiver<StreamCmd>, out: impl FnMut(StreamEvent) + Send)` — blocking thread like the local PTY reader; emits `Connected` right away; read timeouts are ignored; any other read error → `Disconnected(Some("Serial port disconnected"))`; `Input` writes raw bytes; `Break` → `set_break`, sleep 300 ms, `clear_break`; `Resize` ignored.
  - Commands: `connect_serial(app, session_id: String, host_id: String, path: Option<String>, db, crypto, state) -> Result<(), String>`, `stream_break(session_id: String, state)`.

- [ ] **Step 1: Write the failing tests** (`#[cfg(unix)]` ones use `serialport::TTYPort::pair()`)
  - `serial_settings_default_to_9600_8n1`: payload `{protocol: "serial", serial: {path: "/dev/ttyUSB0"}}` → baud 9600, data_bits 8, parity `"none"`, stop_bits 1, flow `"none"`; override path wins.
  - `serial_session_passes_bytes_both_ways`: `run_serial` on one end of a pair; write `"hi"` on the other → `Output("hi")`; `Input(b"ls\r")` → other end reads `ls\r`.
  - `closing_the_other_end_disconnects`: drop the other end → last event `Disconnected(Some("Serial port disconnected"))`.
  - `missing_port_is_named`: `open` on `/dev/shetu-no-such-port` → `Serial port /dev/shetu-no-such-port not found`.
- [ ] **Step 2:** `cargo test --lib -- serial::` → FAIL.
- [ ] **Step 3:** Implement; `rustfmt --edition 2021 src/serial.rs src/stream_session.rs`.
- [ ] **Step 4:** `cargo test --lib -- serial:: stream_session::` → PASS.
- [ ] **Step 5:** Commit `feat(serial): serial port sessions with break`.

### Task 8: Serial hosts, port choice and Send break (web)

**Files:**
- Modify: `src/stores/hosts/hostStore.ts` (`Host.serial`, payload, `address` = path on save), `src/lib/schema/hosts/hostFormSchema.ts` (`serialPath, serialBaud, serialDataBits, serialParity, serialStopBits, serialFlow`), `src/components/hosts/forms/HostForm.tsx` (enable Serial)
- Modify: `src/stores/settings/settingsStore.ts` (device-local `serialPortChoices: Record<string, string>`, like `agentForwardingDecisions`)
- Create: `src/components/connection/SerialPortDialog.tsx` (+ a tiny prompt store or promise helper next to it)
- Modify: `src/lib/terminal/sessionManager.ts` (serial kind), `src/lib/terminal/sessionRestore.ts` / `terminalStore.ts` `restoreSavedPane` (mark restored panes `automatic: true`), `src/lib/terminal/terminalContextMenu.ts:41` + `src/components/terminal/shell/Terminal.tsx` (`Send break` item for serial panes), `DraggableHostCard.tsx` (serial subtitle `path · baud`; a `Change serial port…` menu item)

**Interfaces:**
- Consumes: Task 7 `serial_ports() -> {path, description?}[]`, `connect_serial {sessionId, hostId, path}`, `stream_break {sessionId}`; Task 4 kind dispatch.
- Produces: `SessionParams.automatic?: boolean` (true for restored panes; the reconnect loop counts as automatic). Serial connect: `path = serialPortChoices[hostId] ?? undefined`; when not automatic and the chosen-or-saved path isn't in `serial_ports()`, open `SerialPortDialog` first (pick → save choice → connect; cancel → pane fails `No serial port chosen`); when automatic, connect anyway and let Rust's `Serial port <path> not found` fail the pane (the Reconnect button is manual and may open the picker). Form: Port = select of `serial_ports()` + current value + free text; Baud = select of `1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600` + custom; "Advanced" row for data bits (5–8), parity, stop bits (1, 2), flow.

- [ ] **Step 1: Write the failing tests**
  - `serial form saves port and line settings` (payload `serial` with chosen values; `address` = path).
  - `missing port asks on a manual connect and remembers the choice` (dialog shown; pick → `serialPortChoices[hostId]` saved; `connect_serial` called with that path).
  - `restored serial pane never opens the port picker`.
  - `Send break appears only for serial panes and calls stream_break`.
  - `serial card shows path and baud`.
- [ ] **Step 2:** `bunx vitest run src/components/hosts src/lib/terminal src/components/terminal src/components/connection` → FAIL.
- [ ] **Step 3:** Implement; biome.
- [ ] **Step 4:** Same → PASS; tsc clean.
- [ ] **Step 5:** Commit `feat(serial): serial hosts, port choice per computer and Send break`.

### Task 9: Serial imports; finish

**Files:**
- Modify: `src-tauri/src/import/mod.rs` (`ImportedHost.serial: Option<ImportSerial>`; `pub struct ImportSerial { line: String, speed: u32, data_bits: u8, parity: String, stop_bits: u8, flow: String }`), `putty.rs`, `securecrt.rs`, `mobaxterm.rs`, `tabby.rs`; `src/lib/import/hostImport.ts` (map to `serial`)
- Modify: gap doc Serial row → `| Serial — **done** (2026-12-06, \`feat/telnet-serial\`) | M | med (network gear users) |`

**Interfaces:**
- Produces: PuTTY `SerialLine`, `SerialSpeed`, `SerialDataBits`, `SerialStopHalfbits` (2 → 1, 4 → 2), `SerialParity` (0 none, 1 odd, 2 even, 3 mark, 4 space), `SerialFlowControl` (0 none, 1 software, 2 and 3 hardware); SecureCRT, MobaXterm and Tabby fields from their public docs/sample configs (ledger the source). Unknown values fall back to the Global Constraints defaults.

- [ ] **Step 1: Write the failing tests** `putty_imports_serial_sessions` (COM3, 115200, 8, 1, none, hardware), `securecrt_imports_serial_sessions`, `mobaxterm_imports_serial_sessions`, `tabby_imports_serial_profiles`, web `serial import creates a serial host`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** Implement; gap doc row.
- [ ] **Step 4:** Full: `cargo test --lib`, `bunx vitest run` (exit 0), `bunx tsc --noEmit -p .`, `bunx biome lint .` → PASS.
- [ ] **Step 5:** Commit `feat(import): bring serial sessions over`.
