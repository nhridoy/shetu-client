# Terminal Path Suggestions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** folder and file rows in the terminal suggestion list, with no shell setup.

**Architecture:** the shell integration learns the current folder (OSC 7 or the prompt); a new
`pathSuggestions` source parses the word being typed, lists its folder through a new Tauri command
`shell_list_dir` (local fs for local panes, SFTP on the terminal's own SSH connection for SSH panes),
caches the listing and asks the menu to refresh when it arrives.

**Tech Stack:** TypeScript, React 19, xterm 6, vitest; Rust, Tauri 2, russh 0.62 + russh-sftp.

**Spec:** `docs/superpowers/specs/2026-12-13-terminal-path-suggestions-design.md`

## Global Constraints

- No shell setup. Never write to the PTY to learn the folder.
- Never rustfmt `ssh.rs` or `lib.rs`; hand-edit them. rustfmt only `shell_paths.rs`.
- Biome `check --write` only on touched TS files.
- Detail text: `directory` / `file`. Folder suffix `/`; file suffix one space.

## Review Focus

- A local pane running `ssh` must not list local files at the remote prompt.
- Names with spaces, `'`, `$`, `(` are escaped when typed.
- A listing that fails or never returns must not leave the list stuck or retry on every key.
- An SFTP channel must not outlive its terminal session.
- Typing fast must not fire one listing per key for the same folder.

### Task 1: `shell_list_dir` backend

**Files:** Create `src-tauri/src/shell_paths.rs`; modify `src-tauri/src/ssh.rs` (SessionSlot keeps
`handle: Arc<Handle<SshHandler>>`), `src-tauri/src/lib.rs` (mod + state + command).

- `shell_list_dir(session_id, cwd: Option<String>, dir: String) -> Result<Vec<DirEntry>, String>`,
  `DirEntry { name, dir: bool }`.
- `resolve(base: Option<&str>, home: Option<&str>, dir: &str) -> Option<String>`: `/x` as is,
  `~` / `~/x` from home, else joined to base; None when needed part is missing.
- Local: shell pid from the PTY child; folder only if the PTY's foreground process group is the
  shell (`tcgetpgrp`); `/proc/<pid>/cwd` on Linux, `lsof` on macOS; others None.
- SSH: SFTP opened once per session on the slot's handle, cached; dropped on error or when the
  slot is gone. Home is `canonicalize(".")`.
- Tests: `resolve` cases; local listing of a temp dir marks folders and symlinked folders.

### Task 2: shell integration reports its folder

**Files:** `src/lib/terminal/shellIntegration.ts` + test.

- `promptDir(prompt: string): string | null` for `u@h:~/src$ `, `[u@h ~]$ `, `h:/etc# `,
  `u@h:~$ `; null for `➜  src `, `% `.
- OSC 7 `file://host/path` (percent-decoded) wins over the prompt.
- `ShellIntegration.cwd(): string | null`.

### Task 3: path source

**Files:** Create `src/lib/terminal/pathSuggestions.ts` + test.

- `createPathSuggestions({ list(cwd, dir) => Promise<DirEntry[]>, cwd() => string | null, needsCwd })`
  → `{ matches(input): Suggestion[], onChange(cb): () => void }`.
- Word parse, escape, dirs-only for `cd`/`pushd`, hidden rule, sorting, 5 s cache, one fetch in
  flight per folder.

### Task 4: suggestions + menu rows

**Files:** `suggestions.ts`, `SuggestMenu.tsx`, `suggestMenu.ts` + tests.

- `Suggestion.source` adds `"folder" | "file"`, `label?`, `bold?`.
- `suggest(hostKey, prefix, paths = [])` puts paths first.
- Rows with `label` show it with `bold` chars bold; folder/file icons.

### Task 5: wiring

**Files:** `sessionManager.ts` + `sessionManager.shell.test.ts`.

- SSH and local panes get a path source; Telnet/serial don't. Local passes no cwd.
