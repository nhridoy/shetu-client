# Keyword highlighting and triggers

Gap doc section B, row "Keyword highlighting / triggers".

## Why

Errors and warnings scroll past in long output (builds, logs, `journalctl -f`). Coloring chosen
words in every terminal makes them stand out; a notice when a chosen word appears lets the user
look away from a long-running command.

## Goals

1. Rules: a word or a regular expression, match case on/off, a color, and "notify".
2. Matches in terminal output are drawn in the rule's color, in every open terminal, including
   scrollback, and redrawn when rules change.
3. A rule with "notify" shows a notice naming the host and the matched line, once per completed
   line, only for new output (not when rules change and old output is rescanned).
4. Settings → Terminal: a switch (off by default) and a rule list with add, edit, remove and
   "Restore defaults". Defaults: `error|fail(ed|ure)?|fatal|denied` red, `warn(ing)?` yellow,
   both whole-word, case-insensitive.
5. Rules travel in settings export/import, validated.

## Non-goals

- Changing the data sent to or received from the host; matches are drawn with xterm decorations,
  so copy, search, session history and recordings see the original text.
- Auto-reply triggers (typing a response when text appears): they can send secrets to whatever
  prints the prompt.
- Per-host rules, background colors, OS notifications (no notification plugin in the app today).

## Design

- `src/lib/terminal/highlight.ts`:
  - `HighlightRule { id, pattern, regex, caseSensitive, color, notify }`, `isHighlightRule`,
    `DEFAULT_HIGHLIGHT_RULES`, `MAX_HIGHLIGHT_RULES = 50`, pattern ≤ 200 chars.
  - `compileRules(rules)`: plain words are escaped; invalid expressions are skipped (the editor
    shows the error).
  - `lineText(line, cols)`: the line's text and, per character, its cell column (wide characters
    take two cells).
  - `findMatches(text, compiled)`: matches per rule, empty matches skipped, at most 50 per line,
    text past 500 characters is left out. A rule that runs longer than 50 ms on one row is
    dropped until the rules change.
  - `attachHighlighter(xterm, { rules, onNotify })`: scans lines from the first one not yet
    complete to the cursor line after each parsed write; the cursor line is rescanned until it is
    complete. `refresh(rules)` disposes all decorations and rescans the buffer; it also runs on
    attach and once resizes or screen switches settle (150 ms). A row whose text changes is new
    output and can notify; on a rescan, rows above the lowest cursor row so far count as noticed,
    so rescans never repeat or invent notices.
- `sessionManager` attaches one highlighter per terminal, refreshes them (debounced 300 ms) when
  the switch or rules change, and shows `toast` notices.
- Settings `highlightEnabled: boolean`, `highlightRules: HighlightRule[]`, cleaned on load and
  checked in backups like the color schemes.

## Known limits

- A match that wraps onto the next row isn't found (each row is scanned on its own).
- An expression that repeats a group which itself repeats or has alternatives (`(a+)+`,
  `(a|aa)*`) is refused: it can backtrack for ever on a line a host prints. So is one with more
  than two long repeats (`*`, `+`, or a count of 10 or more), whose work multiplies on a row
  that almost matches. Other shapes can still be slow; a rule that takes over 50 ms on one row
  is dropped until the rules change, so it costs that pause once, not on every row.
- Text past column 500 isn't matched.
- Only the newest 1000 matching lines keep their colors, and a rescan (rule change, resize,
  return from the alternate screen) reads the newest 5000 lines: every colored line holds a
  marker that xterm shifts on each scrollback trim, and thousands of them stall heavy output.
- Nothing is colored on the alternate screen (vim, less, htop, tmux, screen); colors return with
  the normal screen.
