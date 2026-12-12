# Terminal appearance: settings that apply, bundled fonts, color schemes

Gap doc section B, row "Theme editor + importers, more themes, Nerd-font symbol fallback".

## Why

- Since the session-manager rewrite (`1e53247`) every terminal is created with a fixed
  `JetBrains Mono 14px, block, blinking` and the default scrollback. The Appearance and Terminal
  settings pages (font family, font size, cursor style, blinking cursor, scrollback, bell) change
  only their own previews. That is a bug users see first.
- Fonts in the picker are not bundled: a family that isn't installed silently falls back.
- Prompts built for Nerd Fonts (starship, powerlevel10k, eza icons) show boxes.
- Terminal colors are tied to the app theme; there is no way to pick or bring a terminal palette.

## Goals

1. Every terminal (new and already open) follows font family, font size, cursor style, blinking
   cursor, scrollback and bell, and changes apply live.
2. The seven named fonts are bundled (regular + bold, from `@fontsource`, OFL/UFL). "Monospace"
   stays the system font.
3. Nerd Font symbols render with any font: the symbols-only font (Nerd Fonts, MIT) is bundled
   and sits in every font stack after the chosen family.
4. Terminal color scheme, separate from the app theme: "Match app theme" (default, today's
   behavior), any built-in theme's terminal palette, or a custom scheme.
5. Custom schemes: create, edit (name, background, foreground, cursor, selection, 16 ANSI colors),
   delete; import iTerm2 `.itermcolors` and Windows Terminal scheme JSON (one scheme, an array,
   or a `settings.json` with `schemes`).
6. Settings export/import carries the scheme choice and custom schemes, validated.

## Non-goals

- More hand-written built-in themes: import reaches the large public scheme collections, and the
  37 app palettes become selectable on their own.
- Per-host schemes, ligature toggles, font weight settings, scheme sync through the server
  (settings are device-local plus backup today).
- Any code or data from Termoso (clean-room).

## Design

- `src/lib/terminal/appearance.ts` (pure): `fontStack(family)`, `xtermOptions(settings, theme)`
  returns the xterm options above; `ringBell(style, element)` (sound: short WebAudio tone;
  visual: a 150 ms flash class on the pane; none: nothing).
- `sessionManager` creates terminals from `xtermOptions`, subscribes to the settings and theme
  stores and updates every open terminal, then refits. Fonts are awaited with
  `document.fonts.load` before measuring, so the cell size matches the real font.
- `src/lib/terminal/colorSchemes.ts` (pure): `ColorScheme` (`id`, `name`, `TerminalTheme` colors),
  `parseITermColors(text)`, `parseWindowsTerminal(text)`, `isColorScheme(value)`,
  `resolveTerminalTheme(appTheme, choice, customs)`. Choice values: `""` = match app theme,
  `"theme:<id>"` = a built-in palette, `"custom:<id>"`. Unknown or deleted choices fall back to the
  app theme.
- Settings: `terminalScheme: string`, `customSchemes: ColorScheme[]` (at most 50, names ≤ 64
  chars, colors `#rrggbb`). `mergeSettings` drops invalid entries.
- UI: Appearance page gets a "Terminal colors" group: scheme select, New / Import / Edit / Delete,
  and an inline editor with a color input plus hex field per color and the existing live preview.
  Import errors name the file and the reason; nothing is saved on error.

## Known limits

- An imported scheme keeps only the 20 colors we use; extra keys (bold color, badge, etc.) are
  ignored.
- Selection colors with alpha in Windows Terminal JSON are read as opaque and shown at 30% alpha,
  as built-in themes are.
