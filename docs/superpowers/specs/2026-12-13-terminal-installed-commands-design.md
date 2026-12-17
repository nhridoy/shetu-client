# Terminal: suggest installed commands

## Why

The command rows come from a fixed list of 163 common commands. Programs the user installed
themselves (`claude` in `~/.local/bin`, `cargo`, `kubectl`, ...) never show up, so the list feels
incomplete.

## Goal

While the first word is typed, also offer the programs installed where the pane's shell runs.
Built-in descriptions stay where we have one; other names show without a description.

Non-goals: shell functions and aliases, reading the shell's live `PATH` after its startup files
change it, Windows `PATHEXT` beyond `.exe .bat .cmd .com`.

## Approaches

1. **List the usual program folders** (chosen). Local: the app's `PATH` plus home-folder bins
   (`~/.local/bin`, `~/bin`, `~/.cargo/bin`, `~/go/bin`, `~/.bun/bin`, `~/.deno/bin`) and
   `/usr/local/bin`, `/opt/homebrew/bin`, `/snap/bin`. SSH: the standard system bins plus
   `~/.local/bin` and `~/bin`, over the SFTP channel path suggestions already open. No command is
   run on the remote host.
2. **Ask the shell** (`compgen -c` over an exec channel). Exact, but runs a command on the user's
   server and needs bash; non-interactive shells skip `.bashrc`, so `PATH` is often wrong anyway.
3. **Read the shell process's environment** (`/proc/<pid>/environ`). Linux only, and it shows the
   environment at start, before `.profile` adds `~/.local/bin`, which is the case that matters.

## Design

- Rust `shell_list_commands(session_id) -> Vec<String>`: local panes list the folders above
  (executable files, links followed); SSH panes list theirs over the terminal's SFTP channel
  under the same 10 s deadline (files with an execute bit, and links). Names with spaces or
  control characters are dropped; the result is sorted and deduplicated. Missing folders are
  skipped.
- Front end `createInstalledCommands(list)`: loads once on the first command-word key, reused for
  60 s, then reloaded in the background while the old list keeps serving. A failed load serves
  what it had. Serial and Telnet panes don't load.
- `suggest()` merges built-ins and installed names alphabetically for the typed prefix, using our
  description when the name is a built-in.
