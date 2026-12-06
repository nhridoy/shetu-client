# Telnet and Serial connections — design

Date: 2026-12-06 · Status: approved · Gap doc rows: "Telnet", "Serial" (connections phase, items 4–5)

## Why

Network engineers still reach routers, switches, lab boxes and old servers over Telnet, and they
reach console ports (Cisco/Juniper consoles, Raspberry Pi, embedded boards) over a USB-serial
cable. Termius users have both; Shetu has neither, and every importer (PuTTY, SecureCRT,
MobaXterm, Termius CSV, Tabby) drops those sessions today. With both, a switcher's whole session
list comes over and lives next to their SSH hosts.

## Decisions (from the brainstorm)

- **Both are saved hosts.** A host gets a **Protocol**: SSH (default), Telnet or Serial. Telnet and
  Serial hosts are saved, synced, grouped, tagged, searched and imported like any host.
- **Serial port is per computer.** A Serial host stores its port (`/dev/ttyUSB0`, `COM3`) and line
  settings. On a computer where that port doesn't exist, Connect asks you to pick one of this
  computer's ports and remembers the choice **on this device only**; the synced host keeps its
  original port.
- **Telnet login auto-fill.** A Telnet host can save a username and password (encrypted like SSH
  passwords). Shetu types the username at the server's login prompt and the password at its
  password prompt, once each. The host form says Telnet sends them unencrypted.
- **Approach A:** one new Rust "stream session" module holds both kinds (see Approaches).

## Goals

- Open a Telnet or Serial host in a terminal tab like an SSH host: double-click, palette,
  "Run on hosts", split panes, session restore, session history.
- Telnet that behaves like a normal client: window size, terminal type, server echo, full-screen
  programs (`top`, `vi`) draw correctly.
- Serial that works for a router console: pick the port, baud and 8N1-style settings; send a break.
- Imports bring Telnet and Serial sessions in instead of skipping them.

## Non-goals

- Telnet over TLS, Kerberos/NTLM Telnet auth, Telnet through jump hosts or proxies.
- Identities, keys, group-inherited credentials, startup snippets/commands and env vars for Telnet
  or Serial hosts *(my call: Telnet login is just the host's own username/password; the rest are
  SSH concepts)*.
- File transfer over these connections (SFTP, ZMODEM/XMODEM), port forwards, ping/OS detection.
- Serial over the network (RFC 2217), a modem dialer, hex view, logging to a file.
- Mosh (separate later item).

## Anti-goals

- **Sending an SSH password over Telnet without the user choosing it.** Switching a host from SSH
  to Telnet clears the saved password in the form; the user types it again for Telnet.
- Auto-fill that keeps typing secrets into a live shell: each value is sent at most once per
  connection, only at a matching prompt, and never after the user has typed.
- A Serial host that silently opens a different device: a missing port always asks.

## Data model

All new fields live in the host's **encrypted payload**; no plain column, no server change.

- `protocol?: "ssh" | "telnet" | "serial"` — absent means SSH (all existing hosts).
- Telnet: the existing `address`, `port` (default 23), `username`, `password` fields.
  `authType` is `"password"` when a password is saved, else `"none"`.
- Serial: `serial: { path: string, baud: number, dataBits: 5|6|7|8, parity:
  "none"|"even"|"odd"|"mark"|"space", stopBits: 1|2, flow: "none"|"software"|"hardware" }`.
  Defaults: 9600, 8, none, 1, none *(my call: 9600 8N1 is the usual console default)*. `address`
  holds the port path too, so search and cards show it.
- The device-local port choice (`hostId → path`) is stored on this device only (not synced).
- Saving a Telnet or Serial host drops SSH-only fields from the payload (key, identity, jump chain,
  proxy, keepalive, agent forwarding, env, startup) *(my call: no stale SSH settings riding along)*.
- **Older Shetu versions** don't know `protocol` and will treat these hosts as SSH: connecting fails
  at the SSH handshake (no credentials are sent before it). Acceptable; noted in release notes.

## Stream sessions (Rust)

A new module (e.g. `src-tauri/src/stream_session.rs`) with one sessions map keyed by pane id, holding
Telnet and Serial sessions. Commands:

- `connect_telnet(paneId, hostId, cols, rows)` — reads the host payload in Rust (credentials never
  go to the web), opens TCP to address:port (connect timeout as for SSH).
- `connect_serial(paneId, hostId, path?)` — `path` is the device-local override when given.
- `stream_input(paneId, data)`, `stream_resize(paneId, cols, rows)`, `stream_break(paneId)`,
  `stream_disconnect(paneId)`.
- `serial_ports() -> [{ path, description }]` for the host form and the "pick a port" dialog.
- Output, connected, disconnected and error messages go out on the existing **`ssh-output`** event
  with the same `{ sessionId, type, data }` shape, so the web terminal code is shared.

### Telnet

- Written in-house: a small byte-level state machine (IAC, DO/DONT/WILL/WONT, subnegotiation)
  with unit tests *(my call: no Telnet crate is installed; the protocol is small)*.
- Options: accept server **ECHO** and **SGA**; offer **NAWS** (send window size at connect and on
  resize) and **TTYPE** (`xterm-256color`); refuse everything else. `0xFF` in user data is doubled.
- Enter: CR is sent as CR NUL unless BINARY is in effect (RFC 854) — the builder may pick CR LF if
  real servers prove it better; the test server pins the choice.
- **Login auto-fill:** after stripping escape codes, if the text since the last newline ends with
  `login:`, `username:` or `user name:` (case-insensitive, trailing spaces allowed) Shetu sends the
  username + Enter; if it ends with `password:` it sends the password + Enter. Each at most once;
  auto-fill stops for good as soon as the user types anything or after 60 s
  *(my call on the timeout)*. No username saved → nothing typed at the login prompt.
- The server closing the connection → `disconnected`.

### Serial

- The `serialport` crate, reads on a blocking thread like the local shell's PTY. The builder checks
  whether its Linux port listing needs `libudev` at build time and either installs it in CI or turns
  that feature off.
- Opens with the host's settings; **Send break** holds a break for ~300 ms.
- The device disappearing (unplugged) → `disconnected` with "Serial port disconnected".
- Port busy / permission denied → error with the OS reason (Linux: hint about the `dialout` group).

## Web

- `connectionType` gains `"telnet" | "serial"` (session manager, terminal store, Terminal); the
  session manager branches to the new commands for connect, input, resize and destroy.
- **Reconnect:** the existing reconnect (2 tries, 5 s countdown) applies to both *(my call: a
  re-plugged USB adapter or a rebooting router comes back)*.
- **Missing serial port:** if the saved path isn't in `serial_ports()` and there's no device-local
  choice, a dialog lists this computer's ports; the choice is remembered on this device. A host menu
  item "Change serial port…" lets the user re-pick.
- **Send break:** in the terminal tab's context menu for Serial tabs.
- **Session history:** records `telnet` and `serial` sessions (widen the allowed kinds in Rust and
  TS).

### Host form

- **Protocol** selector (SSH / Telnet / Serial) at the top of the Address card.
- Telnet: Name, Address, Port (23), Username, Password, with a note "Telnet sends your username,
  password and everything you type unencrypted."
- Serial: Port (dropdown of detected ports, or type a path), Baud (common rates + custom), and an
  "Advanced" row: data bits, parity, stop bits, flow control.
- General (group, tags) stays. Credentials, Connection, On connect and Environment cards are hidden.

### SSH-only features hidden for Telnet/Serial hosts

SFTP (host details, SFTP host picker, editor), port forwards and their auto-start, ping/OS
detection, host-key checks, agent forwarding, jump-host candidates (a Telnet/Serial host can't be a
jump host), proxies, identities/keys. Host cards show a small "Telnet"/"Serial" badge; Serial cards
show `path · baud`.

## Edge cases (from the builder check)

- **Group jump chain or proxy on a Telnet host (user's decision):** connecting **refuses** with
  `Telnet can't go through a jump host or proxy (set by group "<name>")`, and the host form shows
  the same warning. Never a silent direct connection (the proxies promise). Serial hosts ignore
  jump/proxy settings (there's no network hop to make).
- **"Run on hosts" and other automatic typing on Telnet** *(my call)*: a Telnet session reports
  `connected` only once login auto-fill is finished — the password was sent, or there was nothing to
  auto-fill, or auto-fill stopped (user typed / 60 s) — so "Run on hosts" doesn't type into the login
  prompt. Serial reports `connected` when the port opens. Broadcast input counts as the user typing.
- **Switching a host other things depend on to Telnet/Serial** *(my call)*: the form warns and lists
  what uses it (other hosts' jump chains, its saved port forwards) before saving. Afterwards, an
  SSH route through it fails with `Jump host "<name>" is a Telnet host`, and its port forwards don't
  auto-start and fail with `"<name>" isn't an SSH host` when started.
- **Missing serial port on automatic reconnect or session restore** *(my call)*: automatic
  reconnects and restored tabs never open the port picker; they fail with `Serial port <path> not
  found` and the tab's Reconnect button. Only a manual Connect/Reconnect opens the picker. The same
  applies when this device's remembered port has gone. "Change serial port…" changes only this
  device's choice; editing the Port field in the host form changes the synced port.

## Imports and export

- PuTTY, SecureCRT, MobaXterm, Termius CSV and Tabby map their Telnet and Serial sessions to hosts
  (address/port; serial line, speed, data bits, parity, stop bits, flow). The builder checks each
  format's field names from its public docs or sample files (clean-room). iTerm2 and WinSCP have none.
- ssh_config export skips Telnet/Serial hosts with a note. CSV export keeps them if its format has
  a protocol column, otherwise skips them with a note.

## Approaches considered

| Approach | Trade-off | Picked |
|---|---|---|
| A. One stream-session module for Telnet + Serial, shared commands, same output event | SSH and local untouched; one more command set | **Yes** |
| B. Separate command sets per kind, like the local shell | Simplest to read; the plumbing exists twice | No |
| C. One session API for SSH, local, Telnet, Serial | Cleanest end state; reworks working SSH/local code | No |
| Serial/Telnet as quick-connect only | Smaller; nothing saved or synced, imports keep skipping | No (user chose saved hosts) |

## Delivery

Two PRs on one branch line: **Telnet** first (protocol field, stream-session module, Telnet, host
form, guards, history, imports/export for Telnet), then **Serial** on top (serialport, port picker,
break, Serial imports).

## Left to the builder

- Module and command names; how the device-local port choice is stored.
- The exact Telnet prompt regex within the rules above; CR NUL vs CR LF.
- Tests: Telnet negotiation (NAWS on resize, TTYPE reply, refused options, IAC doubling), auto-fill
  (types once, not after the user types, not without a saved username), an in-test TCP Telnet
  server session end to end; Serial over a pseudo-terminal pair (e.g. `serialport`'s `TTYPort::pair`
  on Unix) for open/read/write/disconnect; host form protocol switching (clears password, hides
  SSH cards); guards (no SFTP/forward/ping for these hosts); importer mappings; history kinds.
- **Manual merge checklist:** Telnet to a public server (e.g. telehack.com:23) and to a router with
  a login prompt; `top`/`vi` over Telnet with a resize; a real USB-serial console at 9600 and
  115200; unplug/replug the adapter; Send break on a router; a Serial host synced to a second
  computer with a different port name; Windows COM ports; Linux user without `dialout`.
