# Terminal Autocomplete Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A dropdown of history, snippets and built-in commands at the cursor as you type, with no shell setup.

**Architecture:** `shellIntegration.ts` learns where input starts from the first key after Enter
and reads the line off the screen (OSC 133 marks still win when present). `suggestions.ts` merges
sources; `suggestMenu.ts` owns keys and state and renders `SuggestMenu.tsx` into the pane.
It replaces `autosuggest.ts` (ghost text) and the shell setup lines.

**Tech Stack:** TypeScript, React 19, @xterm/xterm 6, vitest + happy-dom, biome.

**Spec:** `docs/superpowers/specs/2026-12-13-terminal-autocomplete-design.md`

## Global Constraints

- No shell setup anywhere; the settings page loses the setup lines and copy buttons.
- Keys while the list is open: ↑/↓ move (no wrap), Tab takes, Esc closes until the next printable key; Enter never consumed. List closed: no key consumed.
- First row highlighted when the list opens.
- Prefix match, case-sensitive, item longer than the prefix; max 30 results; 8 rows visible.
- Order: this host's history (newest first), snippets (newest first), other hosts host by host (each newest first), built-ins (alphabetical, only while the prefix has no space). Duplicates keep the first.
- Screen reading only for `ssh` and `local` connections; skips one-character commands; ignores terminal replies and the alternate screen.
- Setting off (`autosuggestEnabled`): no list and nothing saved.
- Settings copy: switch "Suggest commands as you type"; line "Works in any shell. Nothing typed at a hidden prompt, like a password, is saved."; jump toast "No commands in this pane yet".
- Built-in descriptions are our own (termoso is AGPL; never copy it).

## Review Focus

1. Typing at a hidden `sudo` password prompt → no list, nothing saved (Task 1 test).
2. Tab/↑ with the list closed reach the shell (Task 3 test).
3. Enter with the list open runs what's typed: not consumed, nothing sent (Task 3 test).
4. A terminal reply arriving before the first key doesn't move the input start (Task 1 test).
5. Disposing a pane removes the list from the page; blur hides it (Task 3 test).

---

### Task 1: Read typed commands without shell marks

**Files:** Modify `src/lib/terminal/shellIntegration.ts`, `src/lib/terminal/sessionManager.ts` (import of the reply pattern only); Create `src/lib/terminal/terminalReply.ts`; Test `src/lib/terminal/shellIntegration.test.ts`.

**Interfaces:**
- Produces: `attachShellIntegration(xterm, { onCommand, readTyped?: boolean })` (default `false`); `export const TERMINAL_REPLY: RegExp` from `terminalReply.ts`.

- [ ] Tests (real xterm; keys through `t.input(data, true)`, echo through `write`), all with no OSC marks and `readTyped: true` unless stated:
  - `records a typed command` — `$ `, type `ls`, echo, Enter → `onCommand("ls")`.
  - `records what the shell filled in` — type `g`, echo `git status`, Enter → `"git status"`.
  - `saves nothing typed at a hidden prompt` — `Password: `, type `secret` without echo, Enter → not called.
  - `skips one-character answers` — `y` → not called.
  - `starts over after Ctrl+C` — type `ab`, `\x03`, `^C\r\n$ `, type `pwd` → only `"pwd"`.
  - `doesn't record a multi-line paste`.
  - `ignores a terminal reply before the first key` — `output`, reply `\x1b[?1;2c`, `\r\n$ `, type `ls` → `"ls"`.
  - `ignores the alternate screen`.
  - `input() works without marks` — `$ `, type `gi` → `input() === "gi"`.
  - `jumps between typed commands`.
  - `reads nothing typed when readTyped is off`.
  - `lets the shell's marks win` — with A/B/C/D marks and typed keys, one record per command.
- [ ] Implement: `xterm.onData` handler per spec (awaiting → marker + cursorX; `\r` → read, record if length ≥ 2, push prompt marker, awaiting; `\x03`/`\x04`/multi-line paste → awaiting); off once a `B` mark is seen. Move `TERMINAL_REPLY` to `terminalReply.ts`.
- [ ] `vitest run src/lib/terminal/` green; commit `feat(terminal): read typed commands off the screen, no shell setup`.

### Task 2: Suggestion sources

**Files:** Create `src/lib/terminal/commandList.ts`, `src/lib/terminal/suggestions.ts` (+ test); Modify `commandHistory.ts` (+ test), `snippetSuggestions.ts` (+ test).

**Interfaces:**
- Produces: `historyMatches(key: string, prefix: string): { here: string[]; elsewhere: string[] }` (each newest first, `elsewhere` host by host); `snippetMatches(prefix: string): { name: string; command: string }[]` (replaces `suggestSnippet`); `COMMANDS: readonly { name: string; description: string }[]`; `type Suggestion = { text: string; source: "history" | "snippet" | "command"; detail?: string }`; `suggest(hostKey: string, prefix: string): Suggestion[]`.

- [ ] Tests: `historyMatches` order and the other-host split; `snippetMatches` returns names; `suggest`: order, dedupe keeps first, built-ins only without a space, item longer than prefix, at most 30, empty prefix → `[]`; `COMMANDS` names unique and sorted, every description non-empty.
- [ ] Implement; ~150 commands with our own descriptions.
- [ ] Green; commit `feat(terminal): suggestions from history on every host, snippets and built-in commands`.

### Task 3: The list

**Files:** Create `src/lib/terminal/suggestMenu.ts`, `src/components/terminal/shell/SuggestMenu.tsx`, `src/lib/terminal/suggestMenu.test.ts`, `src/lib/terminal/__mocks__/suggestMenu.ts`; Delete `autosuggest.ts`, its test and mock.

**Interfaces:**
- Consumes: `Suggestion`.
- Produces: `attachSuggestMenu(xterm, { container: HTMLElement; input: () => string | null; suggest: (prefix: string) => Suggestion[]; send: (text: string) => void; onSourcesChange?: (cb: () => void) => () => void }): SuggestMenu` with `{ handleKey(e: KeyboardEvent): boolean; dispose(): void }`.

- [ ] Tests (real xterm, happy-dom, DOM queried with `role="listbox"`/`role="option"`, `aria-selected`):
  - opens with the first row selected when input is non-empty; none when input is null or no match;
  - ↓/↑ move without wrapping, consumed;
  - Tab sends the rest of the selected item (built-in adds a space), consumed, list closes;
  - Esc closes and is consumed; a printable key reopens it;
  - Enter not consumed, nothing sent, list closes;
  - Tab and ↑ not consumed while closed;
  - modifier keys and IME composition not consumed;
  - clicking a row sends it;
  - blur hides; dispose removes the list element.
- [ ] Implement: React root in a div appended to `container`; position from `.xterm-screen` size ÷ cols/rows, flip above when no room; update on `onWriteParsed`, `onCursorMove`, sources change; hide on resize, scroll away from the bottom, blur.
- [ ] Green; commit `feat(terminal): dropdown of suggestions at the cursor`.

### Task 4: Wire it in, settings, cleanup

**Files:** Modify `sessionManager.ts`, the session test files that mock `./autosuggest`, `ShellIntegration.tsx` (+ test), `sections.ts`, `sessionManager.shell.test.ts`; Delete `shellSetup.test.ts`; docs: mark the old spec superseded.

- [ ] Tests: session records only while the setting is on; `readTyped` true for ssh/local, false for serial/telnet; list started with history+snippets+built-ins; jump toast text; settings page shows the new switch label and line, no setup blocks.
- [ ] Implement; full suite, tsc, build, `bun run biome lint .`.
- [ ] Commit `feat(terminal): suggestions as you type in settings, setup lines removed`.

### Task 5: Final review

- [ ] Fresh opus review of the branch; fix Critical/Important test-first; minors to the PR body. Update PR #70 title/body, push, `graphify update .`.
