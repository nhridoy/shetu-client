# Terminal appearance implementation plan

**Spec:** docs/superpowers/specs/2026-12-12-terminal-appearance-design.md
**Execution:** native (inline), TDD, one fresh review at the end. Client only.

## Global constraints

- Clean-room: nothing from Termoso.
- biome only on touched files; `graphify update .` after code changes.
- Default behavior unchanged for a user who touches nothing, except settings now apply.

## Tasks

1. **Settings reach the terminal.** `appearance.ts`: `fontStack`, `xtermOptions`, `ringBell`
   (tests in `appearance.test.ts`). `sessionManager` builds terminals from `xtermOptions`, applies
   changes to open terminals and refits, rings the bell on `onBell`
   (`sessionManager.appearance.test.ts`: a font-size change reaches an open terminal).
2. **Bundled fonts + Nerd symbols.** `@fontsource/*` 400/700 imports in `src/main.tsx`;
   `SymbolsNerdFontMono-Regular` under `src/assets/fonts` with `@font-face` and its license;
   `fontStack` puts `"Symbols Nerd Font Mono"` after the family. Fonts awaited before fitting.
3. **Color schemes.** `colorSchemes.ts`: parsers, validator, `resolveTerminalTheme`
   (`colorSchemes.test.ts`: iTerm2 sample, Windows Terminal single/array/settings.json, bad input,
   fallback for unknown choice). Settings fields + `mergeSettings` cleanup; backup `PORTABLE`
   validators (`backup.test.ts`). `sessionManager` resolves through `resolveTerminalTheme`.
4. **UI.** `TerminalColors.tsx` in the Appearance page: select, New, Import, Edit, Delete, editor
   with validation (`TerminalColors.test.tsx`). Settings search entries.
5. **Finish.** Gap doc row marked done; full vitest, tsc, biome, cargo untouched; fresh review.
