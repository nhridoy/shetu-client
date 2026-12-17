# Shell integration and history suggestions — design

> **Superseded** by `2026-12-13-terminal-autocomplete-design.md`: no shell setup, a dropdown instead of ghost text. The OSC 133 reader described here stays as an optional, exact source.

Gap doc row B3: "Shell integration (OSC 133) + history-based autocomplete".

## Intent

When the shell marks its prompts with OSC 133, the terminal knows where each command starts and
what was typed. That gives two things people use every day in other terminals:

- jump between commands in long output (previous / next prompt);
- a fish-style grey suggestion after the cursor, from commands already run on the same host,
  accepted with →.

Non-goals: suggestions without shell marks (guessing input from keystrokes breaks on tab
completion, history recall and line editing), a dropdown list, syncing history between devices,
injecting setup into remote shells automatically.

Anti-goals: storing commands in plain text on disk (they hold passwords and tokens as often as
shell history does); taking keys away from the shell when there is no suggestion.

## Approaches

1. **OSC 133 marks + recorded history (chosen).** Accurate: the shell says where input starts and
   when a command runs; the command text is read from the screen, so tab completion and history
   recall are captured as shown. Needs the shell to emit the marks: fish 4.3+ does by default, and
   Settings gives a few setup lines for bash and zsh.
2. Keystroke tracking (what some clients do). Works with no setup, but records `git ch<Tab>` as
   typed, misses edits, and leaks into passwords typed at prompts that don't echo.
3. Injecting a setup script on connect. No user step, but it types into the remote shell on every
   connect, breaks on unknown shells, and surprises people. Left out.

## Design

- `shellIntegration.ts` — `attachShellIntegration(xterm, { onCommand })` registers an OSC 133
  handler:
  - `A` (prompt start): remembers a marker for jumping; commits a pending command.
  - `B` (input start): remembers where input starts (marker + column).
  - `C` (command runs): reads the command from the input start to the cursor (wrapped rows
    joined); keeps it pending. Multi-line commands, commands starting with a space
    (the `ignorespace` habit), ones over 1000 characters and ones wrapping past 20 rows are skipped.
  - `D;code`: commits the pending command unless the code is 127 (command not found).
  - `input()` gives the text typed so far while the cursor is on the input row and at its end;
    `jump(-1 | 1)` scrolls to the previous / next prompt. Only the newest 500 prompts are kept.
- `commandHistory.ts` — per account, per host key, newest last, no duplicates, 500 per host.
  Saved 1 s after a change to `command-history.json` as one blob encrypted with the account's key
  (`encrypt_secret`, record type `command_history`). While the vault is locked nothing can be
  encrypted or decrypted, so nothing new is written (a save encrypted just before a lock may still
  land, as ciphertext); commands recorded meanwhile stay in memory and are saved on the next change.
  A save only runs while its own account is unlocked, and a clear or forget stops a save already
  under way. Sign-out and device reset drop the in-memory copy.
  `suggestCommand(key, prefix)` is the newest command that starts with the prefix and is longer.
  Host key: the saved host id; `local` for local shells; `user@address:port` for direct connects.
- `snippetSuggestions.ts` — when the host's history has no match, `suggestSnippet(prefix)` offers
  the newest saved snippet that starts with the prefix. Only one-line snippets without `{{variables}}`
  and up to 1000 characters; commands are decrypted once per snippet list change and kept in memory.
- `autosuggest.ts` — after each write and cursor move, shows the rest of the suggestion after the
  cursor as a dimmed decoration. → at the end of the input types it (through `sendInput`, so
  broadcast panes get it too). No suggestion: → goes to the shell as usual.
- Settings → Terminal → "Shell integration": switch "Suggest commands from history" (default on;
  it only shows when the shell marks prompts), "Clear command history", and the bash / zsh setup
  lines with copy buttons. `autosuggestEnabled` is in backups.
- Shortcuts "Previous command" (Ctrl+Shift+↑, ⌘↑) and "Next command" (Ctrl+Shift+↓, ⌘↓), rebindable.
  With no marks yet, a notice says how to set them up.

## Known limits

- Nothing happens until the shell emits OSC 133 (fish 4.3+, or the setup lines at the end of the
  rc file, after any prompt framework).
- Commands run in the last second before sign-out, or while the vault is locked and before the
  next command, may not be saved.
- A right-side prompt (zsh `RPROMPT`) means the cursor is never at the end, so no suggestion.
- Suggestions assume one cell per character; wide characters in a suggestion may be cut early.
- History is per device. Snippets follow the vault and sync as usual.
