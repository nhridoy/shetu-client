# Keyword highlighting implementation plan

**Spec:** docs/superpowers/specs/2026-12-12-keyword-highlighting-design.md
**Execution:** native (inline), TDD, one fresh review at the end. Client only.

## Global constraints

- Clean-room: nothing from Termoso. Output bytes are never changed.
- biome only on touched files; `graphify update .` after code changes.

## Tasks

1. **Matching.** `highlight.ts` rule type, validator, defaults, `compileRules`, `lineText`,
   `findMatches` (`highlight.test.ts`: words vs regex, case, whole-word defaults, invalid regex
   skipped, empty matches, wide characters map to cells, caps).
2. **Highlighter.** `attachHighlighter` on a real xterm `Terminal` (`highlight.test.ts`:
   decorations at the right x/width/color, cursor line rescanned, notify once per completed line,
   refresh rescans scrollback without notifying, disabled draws nothing).
3. **Settings + sessions.** `highlightEnabled`, `highlightRules` with load cleanup and backup
   validators; `sessionManager` attaches, refreshes (debounced) and toasts
   (`sessionManager.appearance.test.ts`).
4. **UI.** `KeywordHighlighting.tsx` on the Terminal settings page (`KeywordHighlighting.test.tsx`):
   switch, add/edit/remove, invalid regex message, restore defaults; settings search entries.
5. **Finish.** Gap doc row; full vitest, tsc, biome, build; fresh review; PR.
