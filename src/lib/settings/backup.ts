import { isColorScheme, MAX_SCHEMES } from "@/lib/terminal/colorSchemes";
import { isHighlightRule, MAX_HIGHLIGHT_RULES } from "@/lib/terminal/highlight";
import {
  type AppSettings,
  SCHEME_CHOICE,
  useSettingsStore,
} from "@/stores/settings/settingsStore";
import {
  effectiveBinding,
  findConflicts,
  sanitizeOverrides,
  useShortcutStore,
} from "@/stores/shortcuts/shortcutStore";
import { type Theme, themes, useThemeStore } from "@/stores/themeStore";
import {
  BELL_STYLES,
  CURSOR_STYLES,
  connectTimeoutValid,
  FONT_FAMILIES,
  FONT_SIZE,
  keepaliveValid,
  SCROLLBACK,
  TERM_TYPES,
} from "./options";

const oneOf =
  (list: readonly unknown[]) =>
  (v: unknown): boolean =>
    list.includes(v);
const intIn = (min: number, max: number) => (v: unknown) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const bool = (v: unknown) => typeof v === "boolean";

/**
 * What a settings file may carry, each with its check. Left out on purpose:
 * per-device approvals (agent forwarding, ProxyCommand, serial ports, open-with
 * apps), the agent socket path, app lock (a security choice for this device), and
 * trustNewHosts / recordTerminalOutput, which a file from elsewhere must never
 * switch on silently.
 */
const PORTABLE: { [K in keyof AppSettings]?: (v: unknown) => boolean } = {
  fontFamily: oneOf(FONT_FAMILIES),
  fontSize: intIn(FONT_SIZE.min, FONT_SIZE.max),
  cursorStyle: oneOf(CURSOR_STYLES),
  cursorBlink: bool,
  scrollback: intIn(SCROLLBACK.min, SCROLLBACK.max),
  bellStyle: oneOf(BELL_STYLES),
  sshKeepaliveSecs: (v) => typeof v === "number" && keepaliveValid(v),
  sshConnectTimeoutSecs: (v) => typeof v === "number" && connectTimeoutValid(v),
  sshTerminalType: oneOf(TERM_TYPES),
  terminalScheme: (v) =>
    v === "" || (typeof v === "string" && SCHEME_CHOICE.test(v)),
  customSchemes: (v) =>
    Array.isArray(v) &&
    v.length <= MAX_SCHEMES &&
    v.every(isColorScheme) &&
    new Set(v.map((s) => s.id)).size === v.length,
  highlightEnabled: bool,
  autosuggestEnabled: bool,
  suggestInstalledCommands: bool,
  highlightRules: (v) =>
    Array.isArray(v) &&
    v.length <= MAX_HIGHLIGHT_RULES &&
    v.every(isHighlightRule) &&
    new Set(v.map((r) => r.id)).size === v.length,
};

export interface SettingsBackup {
  app: "shetu";
  version: 1;
  settings: Partial<AppSettings>;
  theme: Theme;
  shortcuts: Record<string, string>;
}

export function buildBackup(): SettingsBackup {
  const all = useSettingsStore.getState().settings;
  const settings: Record<string, unknown> = {};
  for (const key of Object.keys(PORTABLE) as (keyof AppSettings)[])
    settings[key] = all[key];
  return {
    app: "shetu",
    version: 1,
    settings: settings as Partial<AppSettings>,
    theme: useThemeStore.getState().currentTheme,
    shortcuts: { ...useShortcutStore.getState().overrides },
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

// Older versions exported a flat object of these keys, with no app or version.
const LEGACY_KEYS = [
  "theme",
  "fontSize",
  "fontFamily",
  "cursorStyle",
  "cursorBlink",
  "scrollback",
  "bellStyle",
];

function normalize(raw: unknown): Record<string, unknown> | null {
  if (!isObject(raw)) return null;
  if (raw.app === "shetu" && raw.version === 1) return raw;
  if (raw.app === undefined && LEGACY_KEYS.some((k) => Object.hasOwn(raw, k))) {
    const { theme, ...settings } = raw;
    return { app: "shetu", version: 1, settings, theme };
  }
  return null;
}

// One import at a time, even across remounts of the page: two files applied
// together would interleave their shortcut resets and leave a mix of both.
let queue: Promise<unknown> = Promise.resolve();

/** Applies every value that passes its check; anything else is counted and left alone. */
export function applyBackup(
  input: unknown,
): Promise<{ applied: number; skipped: number }> {
  const run = queue.then(() => apply(input));
  queue = run.catch(() => {});
  return run;
}

async function apply(
  input: unknown,
): Promise<{ applied: number; skipped: number }> {
  const raw = normalize(input);
  if (!raw) throw new Error("Not a Shetu settings file");
  let applied = 0;
  let skipped = 0;

  const { updateSetting } = useSettingsStore.getState();
  if (raw.settings !== undefined && !isObject(raw.settings)) skipped++;
  else if (isObject(raw.settings)) {
    for (const [key, value] of Object.entries(raw.settings)) {
      // Own keys only: "toString" or "__proto__" must not reach a check or the store.
      const valid = Object.hasOwn(PORTABLE, key)
        ? PORTABLE[key as keyof AppSettings]
        : undefined;
      if (valid?.(value)) {
        await updateSetting(key as keyof AppSettings, value as never);
        applied++;
      } else skipped++;
    }
  }

  if (raw.theme !== undefined) {
    if (typeof raw.theme === "string" && Object.hasOwn(themes, raw.theme)) {
      await useThemeStore.getState().setTheme(raw.theme as Theme);
      applied++;
    } else skipped++;
  }

  if (raw.shortcuts !== undefined && !isObject(raw.shortcuts)) skipped++;
  else if (isObject(raw.shortcuts)) {
    const given = raw.shortcuts;
    const valid = sanitizeOverrides(given);
    const ids = Object.keys(valid) as (keyof typeof valid)[];
    const total = Object.keys(given).length;
    // Nothing this version knows (e.g. a file from a newer one): keep the current
    // keys rather than wipe them. An empty object still means "all defaults".
    if (total > 0 && ids.length === 0) skipped += total;
    else {
      const shortcuts = useShortcutStore.getState();
      await shortcuts.resetAll();
      for (const id of ids) await shortcuts.setBinding(id, valid[id] as string);
      // Checked once all are in, so a swap of two keys survives; a key that still
      // clashes (e.g. a Linux override meeting a Mac default) goes back to default.
      // Repeated until stable: a reset key's default can clash with another import.
      const live = new Set(ids);
      let clashes = 0;
      for (let changed = true; changed; ) {
        changed = false;
        for (const id of live)
          if (findConflicts(id, effectiveBinding(id)).length) {
            await shortcuts.resetBinding(id);
            live.delete(id);
            clashes++;
            changed = true;
          }
      }
      applied += ids.length - clashes;
      skipped += total - ids.length + clashes;
    }
  }
  return { applied, skipped };
}
