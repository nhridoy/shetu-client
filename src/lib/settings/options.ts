/** Choices the settings pages offer; import accepts nothing outside them. */
export const FONT_FAMILIES = [
  "JetBrains Mono",
  "Fira Code",
  "Source Code Pro",
  "Monospace",
  "Cascadia Code",
  "Iosevka",
  "Victor Mono",
  "Ubuntu Mono",
] as const;

export const FONT_SIZE = { min: 10, max: 24 } as const;
export const SCROLLBACK = { min: 1000, max: 100000, step: 1000 } as const;
export const CURSOR_STYLES = ["block", "underline", "bar"] as const;
export const BELL_STYLES = ["none", "sound", "visual"] as const;
export const TERM_TYPES = ["xterm-256color", "xterm", "vt100"] as const;

export const keepaliveValid = (n: number) =>
  Number.isInteger(n) && (n === 0 || (n >= 5 && n <= 600));
export const connectTimeoutValid = (n: number) =>
  Number.isInteger(n) && n >= 5 && n <= 60;
