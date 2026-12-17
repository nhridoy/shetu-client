# Terminal autocomplete — design

Replaces the ghost-text suggestions and the copy-paste shell setup from
`2026-12-13-shell-integration-design.md` (PR #70, not merged). The OSC 133 reader stays as an
optional, more exact source.

## Intent

Typing in a terminal shows a dropdown of commands to finish what was typed, like Termius and
termoso: no setup on the host, works in any shell, on any host. The first version needed lines
pasted into `~/.bashrc` and showed a single dimmed completion; the user found it impractical and
unlike every other app.

## Decided (by the user)

- No shell setup. Ever. It must work the moment a terminal opens.
- A dropdown at the cursor with a source icon per row, like the Termius/termoso screenshots.
- Sources: command history, snippets, built-in commands with a short description.
- Keys (option A): while the list is open, ↑/↓ move the highlight, Tab takes it, Esc closes.
  Enter always runs exactly what is on the line and closes the list. With the list closed every
  key goes to the shell as before (↑ on an empty line is still shell history).

## Goals

- Suggestions appear as soon as one character is typed at a shell prompt.
- History: this host's commands first, then the account's commands from other hosts.
- Snippets: one-line snippets without `{{variables}}`, shown with their name.
- Built-in commands: a list we write ourselves (name + one-line description), offered while the
  first word is being typed.
- Jump to previous/next command (Ctrl+Shift+↑/↓) works without setup.

## Non-goals

- Flag, subcommand or file-path completion.
- Fuzzy or substring matching: prefix only (predictable, and taking an item only ever adds text).
- Snippets with variables (the command palette already fills those in).
- History sync between devices.

## Anti-goals (a failure even if it works)

- Asking the user to change anything on the host.
- Changing what Enter runs, or typing anything the user didn't pick.
- Saving text typed at a prompt that doesn't echo (passwords).
- Stealing Tab, ↑, ↓ or Esc while the list is closed.

## Approaches

1. **Read the line off the screen (chosen).** On the first key after Enter, remember where the
   cursor is: that is where input starts. What's typed is the screen text from there to the cursor.
   Sees Tab completion, ↑ history recall and readline edits, because it reads the result; skips
   password prompts by itself (nothing is echoed). Termius and termoso work this way.
2. **Track keystrokes only.** Rebuild the line from the keys sent. Breaks on Tab completion,
   ↑ history, Ctrl+R and any readline editing. Rejected.
3. **Inject OSC 133 hooks into the remote shell on connect.** Exact, but changes the user's
   session, shell-specific, and visible in `history`. Rejected (anti-goal: changing the host).

When the shell emits OSC 133 by itself (fish 4.3+, or a user's own setup), those marks are used
instead of the heuristic, and the exit-code-127 filter applies.

## Design

### Where input starts — `shellIntegration.ts`

Extends `attachShellIntegration(xterm, { onCommand })`; its outward API (`input()`, `jump()`,
`dispose()`, `onCommand`) stays.

- Subscribes to `xterm.onData` (the user's keys and pastes for this pane only; broadcast copies
  to other panes are not seen there, which is fine).
- Ignores terminal replies (the `TERMINAL_REPLY` pattern now in `sessionManager.ts`; move it to a
  shared spot both use).
- Ignores everything while the alternate screen is active, and switches off entirely for the
  session once an OSC 133 `B` mark is seen (marks mode, as today).
- `awaiting` starts true. On data while awaiting: put a marker at the cursor row and remember
  `cursorX` as the input start; `awaiting = false`. The data is handled by xterm afterwards, and
  the echo arrives later, so the cursor is still at the prompt's end.
- Data containing `\r`: read the command (same reader as today: input start → cursor, wrapped rows
  joined cell by cell, the existing filters), record it through `onCommand` straight away, keep its
  row as a prompt marker for jumping, `awaiting = true`.
- `\x03` (Ctrl+C), `\x04` (Ctrl+D): `awaiting = true`, nothing recorded.
- A paste with a line break inside: nothing recorded, `awaiting = true`.
- Extra filter in this mode: skip one-character commands (answers like `y` to a program's
  question).
- A column change clears the input start (as in the current code).
- **Only at a shell prompt** (added after review): the row's text left of the input start is
  kept when typing begins. Input counts (for the list and for saving) only while that same text
  is still left of the input on the cursor's line and contains a prompt sign (`$ # % > ❯ ➜ λ »`).
  This keeps out answers to questions that show what's typed (`aws configure`'s key, git's
  username), pager searches (`less`), Ctrl+R searches and keys typed before the prompt came
  back. When the shell reprints the same prompt (double-Tab list, Ctrl+L), the start follows it.
- Typed text is read only up to the cursor (a right-side prompt stays out); with text right at
  the cursor (mid-line edit, zsh-autosuggestions' grey text) there is no list and nothing saved.
- Whether a session reads typed keys is asked on every key: a saved host's connection type is
  only known after the session is made.

### Suggestions — `suggestions.ts` (new)

`suggest(prefix, hostKey): Suggestion[]` where
`Suggestion = { text: string; source: "history" | "snippet" | "command"; label?: string; detail?: string }`.

- Prefix match, case-sensitive; the item must be longer than the prefix.
- Order: this host's history (newest first), snippets (newest first), other hosts' history
  (newest first), built-in commands (alphabetical; only while the prefix has no space).
- Duplicate texts keep the first. At most 30 results.
- `commandHistory.ts` gains a way to read other hosts' history for the account.
- `snippetSuggestions.ts` returns name + command pairs instead of commands.
- Built-in list `commandList.ts`: about 150 common Unix/Linux commands, our own one-line
  descriptions (clean-room: not taken from termoso).

### The list — `SuggestMenu.tsx` + `suggestMenu.ts` (replace `autosuggest.ts`)

- One React root per pane, mounted inside the session container, absolutely positioned at the
  cursor cell (cell size from the `.xterm-screen` element ÷ cols/rows). Opens below the cursor;
  above when there isn't room. Up to 8 rows visible, scrolls; width 280–480 px.
- Row: icon (history: clock; snippet: snippet icon used in the Snippets page; command: terminal),
  the text with the typed part in bold, right-aligned muted detail (snippet name or description).
  Styled like the app's other popovers (theme colours, same font as the terminal for the text).
- Shown when: the setting is on, the pane has focus, normal screen, `input()` is non-empty and the
  cursor is at its end, and there is at least one suggestion. Updated after each write and cursor
  move (as the ghost text was); hidden on blur, resize and scroll.
- Keys go through the existing `attachCustomKeyEventHandler` first look:
  - ↑/↓: move the highlight (no wrap), consumed.
  - Tab: type the rest of the highlighted item (built-in commands add a space) through
    `sendInput`, so broadcast panes get it too; consumed.
  - Esc: close until the next printable key; consumed.
  - Everything else, including Enter: not consumed. Enter also closes the list.
- Mouse: clicking a row takes it.

### Settings → Terminal → Shell integration

- The switch becomes "Suggest commands as you type" (same `autosuggestEnabled` key, so backups and
  saved settings carry over).
- "Clear command history" stays.
- The bash/zsh setup blocks, copy buttons, `SETUP` and its real-bash test go.
- One line: "Works in any shell. Nothing typed at a hidden prompt, like a password, is saved."
- The jump toast says "No commands in this pane yet" and no longer points to setup.

### Storage, privacy

Unchanged: per account, per host, 500 per host, encrypted with the account key, never synced.

## Known limits

- Typing before the previous command's output ends puts the input start in the wrong place
  until the next Enter.
- Ctrl+L or a prompt redraw mid-typing loses the part typed before it until the next Enter.
- REPLs whose prompt has a prompt sign (`python`'s `>>>`, `psql`'s `=#`) get suggestions too,
  and their lines are saved to the host's history.
- A prompt with none of the prompt signs gets no list and nothing saved.
- With zsh-autosuggestions showing grey text, there's no list and the command isn't saved.
- A command wrapping onto a second row shows no list (input is read from one row, as today).
- Without marks, a mistyped command (`command not found`) is saved too.

## Calls made without asking (please check)

- **The first row is highlighted when the list opens**, so Tab takes it straight away. That is
  what option A means: while the list is open, Tab belongs to the list, not to the shell's own
  completion. Esc first, then Tab, reaches the shell.
- **Switching suggestions off also stops saving.** With the switch off nothing is read from the
  screen or saved (OSC 133 marks included); jumping between commands still works.
- **"Other hosts' history" goes host by host**, each newest first. History has no timestamps, and
  adding them would mean changing the encrypted file for little gain.
- **On for SSH and local terminals only.** Serial and Telnet are mostly router/switch consoles:
  pagers like `--More--` wait for a key mid-output, which would break where input starts, and the
  built-in list is Unix commands.
- **Built on PR #70's branch**, which isn't merged; the `autosuggestEnabled` key keeps its name.

## Left to the builder

- Exact styling within the app's theme; icon picks.
- Where the shared reply pattern lives.
- Test layout.
