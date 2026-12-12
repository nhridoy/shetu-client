import {
  type AnsiColors,
  hexToRgba,
  type TerminalTheme,
  type Theme,
  terminalThemeFor,
  themes,
} from "@/stores/themeStore";

/** A user's terminal palette: the colors xterm uses, kept as #rrggbb. */
export interface ColorScheme extends AnsiColors {
  id: string;
  name: string;
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
}

export type SchemeColors = Omit<ColorScheme, "id">;

export const ANSI_KEYS: (keyof AnsiColors)[] = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];

export const COLOR_KEYS = [
  "background",
  "foreground",
  "cursor",
  "selection",
  ...ANSI_KEYS,
] as const;

export const MAX_SCHEMES = 50;
export const MAX_SCHEME_NAME = 64;

const HEX = /^#[0-9a-f]{6}$/i;
/** Ids a "custom:<id>" choice can carry (UUIDs fit). */
export const SCHEME_ID = /^[\w-]{1,64}$/;

export function isColorScheme(value: unknown): value is ColorScheme {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    SCHEME_ID.test(v.id) &&
    typeof v.name === "string" &&
    v.name.trim().length > 0 &&
    v.name.length <= MAX_SCHEME_NAME &&
    COLOR_KEYS.every(
      (key) => typeof v[key] === "string" && HEX.test(v[key] as string),
    )
  );
}

/** "" follows the app theme; "theme:<id>" is a built-in palette; "custom:<id>" a user scheme. */
export function resolveTerminalTheme(
  appTheme: Theme,
  choice: string,
  customs: readonly ColorScheme[],
): TerminalTheme {
  if (choice.startsWith("theme:")) {
    const id = choice.slice("theme:".length) as Theme;
    if (Object.hasOwn(themes, id)) return terminalThemeFor(id);
  }
  if (choice.startsWith("custom:")) {
    const scheme = customs.find((s) => s.id === choice.slice("custom:".length));
    if (scheme) {
      const ansi = Object.fromEntries(
        ANSI_KEYS.map((key) => [key, scheme[key]]),
      ) as unknown as AnsiColors;
      return {
        background: scheme.background,
        foreground: scheme.foreground,
        cursor: scheme.cursor,
        cursorAccent: scheme.background,
        selectionBackground: hexToRgba(scheme.selection, 0.3),
        ...ansi,
      };
    }
  }
  return terminalThemeFor(appTheme);
}

const toHex = (unit: number) =>
  Math.round(unit * 255)
    .toString(16)
    .padStart(2, "0");

/** iTerm2 `.itermcolors`: a plist of color dicts with 0–1 components. */
export function parseITermColors(text: string, name: string): SchemeColors {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const top = doc.querySelector("plist > dict");
  if (doc.querySelector("parsererror") || !top)
    throw new Error("isn't an iTerm2 color file");
  const entries = dictEntries(top);
  const color = (key: string) => {
    const dict = entries.get(key);
    if (dict?.tagName !== "dict") throw new Error(`has no ${key}`);
    const parts = dictEntries(dict);
    const unit = (component: string) => {
      const text = parts.get(`${component} Component`)?.textContent?.trim();
      const value = text ? Number(text) : Number.NaN;
      if (!(value >= 0 && value <= 1)) throw new Error(`has a bad ${key}`);
      return value;
    };
    return `#${toHex(unit("Red"))}${toHex(unit("Green"))}${toHex(unit("Blue"))}`;
  };
  const scheme: Record<string, string> = {
    name,
    background: color("Background Color"),
    foreground: color("Foreground Color"),
  };
  scheme.cursor = entries.has("Cursor Color")
    ? color("Cursor Color")
    : scheme.foreground;
  scheme.selection = entries.has("Selection Color")
    ? color("Selection Color")
    : scheme.foreground;
  ANSI_KEYS.forEach((key, i) => {
    scheme[key] = color(`Ansi ${i} Color`);
  });
  return scheme as unknown as SchemeColors;
}

function dictEntries(dict: Element): Map<string, Element> {
  const entries = new Map<string, Element>();
  const children = Array.from(dict.children);
  children.forEach((child, i) => {
    const value = children[i + 1];
    if (child.tagName === "key" && value)
      entries.set(child.textContent ?? "", value);
  });
  return entries;
}

// Windows Terminal names magenta "purple".
const WT_NAMES: Record<string, string> = {
  magenta: "purple",
  brightMagenta: "brightPurple",
};

/** Windows Terminal: one scheme, an array of them, or a settings file with `schemes`. */
export function parseWindowsTerminal(text: string): SchemeColors[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("isn't valid JSON (comments aren't supported)");
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && "schemes" in data
      ? (data as { schemes: unknown }).schemes
      : data && typeof data === "object" && "name" in data
        ? [data]
        : [];
  if (!Array.isArray(list) || list.length === 0)
    throw new Error("has no color schemes");
  if (list.length > MAX_SCHEMES)
    throw new Error(`has more than ${MAX_SCHEMES} schemes`);
  return list.map((raw) => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const name =
      typeof s.name === "string" && s.name.trim() ? s.name.trim() : "";
    if (!name) throw new Error("has a scheme with no name");
    const hex = (key: string, fallback?: string) => {
      const value = s[key];
      if (value === undefined && fallback) return fallback;
      if (
        typeof value !== "string" ||
        !/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)
      )
        throw new Error(
          `has a bad color in ${name}: "${String(value ?? key)}"`,
        );
      // #rgb shorthand → #rrggbb; alpha on #rrggbbaa is dropped.
      const full =
        value.length === 4
          ? `#${[...value.slice(1)].map((c) => c + c).join("")}`
          : value;
      return full.slice(0, 7).toLowerCase();
    };
    const foreground = hex("foreground");
    const scheme: Record<string, string> = {
      name: name.slice(0, MAX_SCHEME_NAME),
      background: hex("background"),
      foreground,
      cursor: hex("cursorColor", foreground),
      selection: hex("selectionBackground", foreground),
    };
    for (const key of ANSI_KEYS) scheme[key] = hex(WT_NAMES[key] ?? key);
    return scheme as unknown as SchemeColors;
  });
}
