# Shell integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** OSC 133 prompt marks, prompt jumping, and history suggestions accepted with →.

**Architecture:** three small modules in `src/lib/terminal/` (marks, history, suggestion) wired per
session in `sessionManager.ts`; a settings group and two shortcuts.

**Tech Stack:** xterm 6 (`parser.registerOscHandler`, markers, decorations), `@tauri-apps/plugin-store`,
`encryptSecret` / `decryptSecret`, vitest + happy-dom.

**Spec:** `docs/superpowers/specs/2026-12-13-shell-integration-design.md`

## Global Constraints

- History on disk only encrypted (`encryptSecret(json, "command_history")`), file `command-history.json`.
- Caps: 500 commands per host, 1000 characters per command, 500 prompt marks.
- Exit code 127 is not recorded; a leading space is not recorded; multi-line commands are not recorded.
- → is taken from the shell only while a suggestion shows and the cursor is at the end of the input.

## Review Focus

- Commands typed while the vault is locked must not be written unencrypted, nor lost on unlock.
- Two accounts on one device never see each other's history.
- A password typed at a non-echoing prompt after `B` (e.g. `sudo`) is not recorded (it never shows on screen).
- Alternate screen (vim) shows no suggestion and → reaches vim.
- A suggestion must disappear as soon as the input stops matching.

### Task 1: shellIntegration.ts
Tests (`shellIntegration.test.ts`, real xterm): records `ls -la` after `C` + `D;0`; drops on `D;127`;
skips leading space; commits on next `A` when no `D`; skips multi-line; joins a wrapped command;
`input()` is the typed text after `B`, null after `C` and when the cursor isn't at the end;
`jump` scrolls to previous / next prompt rows.

### Task 2: commandHistory.ts
Tests: newest prefix match; duplicates move to newest; cap 500; skip > 1000 chars; save encrypts
the JSON for the current account; load decrypts and merges with commands recorded before load;
a failed encrypt keeps commands in memory; `clearCommandHistory` empties memory and file.

### Task 3: autosuggest.ts + session wiring
Tests: ghost decoration at cursor with the suffix; none on the alternate screen; → sends the
suffix through `send`; → without suggestion passes through; sessionManager records commands under
the host key and honors the setting.

### Task 4: settings, backups, UI, shortcuts
Tests: setting default + backup validator; Settings group switch / clear / copy; shortcut registry
entries and jump handler; notice when no marks.
