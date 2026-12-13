import { invoke } from "@tauri-apps/api/core";
import { load } from "@tauri-apps/plugin-store";
import { create } from "zustand";
import {
  BELL_STYLES,
  CURSOR_STYLES,
  FONT_FAMILIES,
  FONT_SIZE,
  SCROLLBACK,
} from "@/lib/settings/options";
import {
  type ColorScheme,
  isColorScheme,
  MAX_SCHEMES,
} from "@/lib/terminal/colorSchemes";
import {
  DEFAULT_HIGHLIGHT_RULES,
  type HighlightRule,
  isHighlightRule,
  MAX_HIGHLIGHT_RULES,
} from "@/lib/terminal/highlight";

export type CursorStyle = "block" | "underline" | "bar";
export type BellStyle = "none" | "sound" | "visual";
export type SshTerminalType = "xterm-256color" | "xterm" | "vt100";

export interface AppSettings {
  theme: string;
  fontFamily: string;
  fontSize: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  scrollback: number;
  bellStyle: BellStyle;
  recordTerminalOutput: boolean;
  trustNewHosts: boolean;
  sshKeepaliveSecs: number;
  sshConnectTimeoutSecs: number;
  sshTerminalType: SshTerminalType;
  sshAgentPath: string;
  /** Host id → whether this device allows agent forwarding to it. Device-local, never synced. */
  agentForwardingDecisions: Record<string, boolean>;
  /** Proxy id → the exact command this device approved for it. Device-local, never synced. */
  proxyCommandApprovals: Record<string, string>;
  /** Serial host id → this device's own port for it. Device-local, never synced. */
  serialPortChoices: Record<string, string>;
  /** App lock after this many idle minutes; 0 = off. One of LOCK_IDLE_MINUTES. */
  lockAfterIdleMinutes: number;
  /** App lock when the computer sleeps or the OS screen locks. */
  lockOnSystemLock: boolean;
  /** "Open with…" app per file extension, for remote edits. */
  openWithApps: Record<string, string>;
  /** Teammates see this device online and the shared hosts it is connected to. Device-local. */
  sharePresence: boolean;
  /** Terminal colors: "" follows the app theme, "theme:<id>" or "custom:<id>". */
  terminalScheme: string;
  customSchemes: ColorScheme[];
  /** Color matches of highlightRules in terminal output. */
  highlightEnabled: boolean;
  autosuggestEnabled: boolean;
  /** Also offer every program installed where the shell runs, not just common commands. */
  suggestInstalledCommands: boolean;
  highlightRules: HighlightRule[];
}

export const LOCK_IDLE_MINUTES = [0, 1, 5, 15, 30, 60] as const;

const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  fontFamily: "JetBrains Mono",
  fontSize: 14,
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 10000,
  bellStyle: "none",
  recordTerminalOutput: false,
  trustNewHosts: false,
  sshKeepaliveSecs: 30,
  sshConnectTimeoutSecs: 10,
  sshTerminalType: "xterm-256color",
  sshAgentPath: "",
  agentForwardingDecisions: {},
  proxyCommandApprovals: {},
  serialPortChoices: {},
  lockAfterIdleMinutes: 0,
  lockOnSystemLock: true,
  openWithApps: {},
  sharePresence: true,
  terminalScheme: "",
  customSchemes: [],
  highlightEnabled: false,
  autosuggestEnabled: true,
  suggestInstalledCommands: false,
  highlightRules: DEFAULT_HIGHLIGHT_RULES,
};

export const SCHEME_CHOICE = /^(theme|custom):[\w-]{1,64}$/;

const SSH_TERMS: string[] = ["xterm-256color", "xterm", "vt100"];

const STORE_KEY = "settings.json";

// Rust starts with this off, so a failed push never trusts more than the user chose.
function pushTrustNewHosts(enabled: boolean) {
  void invoke("set_trust_new_hosts", { enabled }).catch(() => {});
}

function pushSshDefaults(s: AppSettings) {
  void invoke("set_ssh_defaults", {
    keepaliveSecs: s.sshKeepaliveSecs,
    connectTimeoutSecs: s.sshConnectTimeoutSecs,
    term: s.sshTerminalType,
    agentPath: s.sshAgentPath,
  }).catch(() => {});
}

function pushProxyCommandApprovals(approvals: Record<string, string>) {
  return invoke("set_proxy_command_approvals", { approvals }).catch(() => {});
}

function mergeSettings(saved: Partial<AppSettings> | null): AppSettings {
  const merged: AppSettings = { ...DEFAULT_SETTINGS };
  if (saved) {
    for (const key of Object.keys(saved) as (keyof AppSettings)[]) {
      const val = saved[key];
      if (val !== undefined && val !== null) {
        (merged as unknown as Record<string, unknown>)[key] = val;
      }
    }
  }
  // These reach xterm, whose option setters throw on values it doesn't know.
  const within = (n: number, range: { min: number; max: number }) =>
    Number.isInteger(n) && n >= range.min && n <= range.max;
  if (!(FONT_FAMILIES as readonly string[]).includes(merged.fontFamily))
    merged.fontFamily = DEFAULT_SETTINGS.fontFamily;
  if (!within(merged.fontSize, FONT_SIZE))
    merged.fontSize = DEFAULT_SETTINGS.fontSize;
  if (!within(merged.scrollback, SCROLLBACK))
    merged.scrollback = DEFAULT_SETTINGS.scrollback;
  if (!(CURSOR_STYLES as readonly string[]).includes(merged.cursorStyle))
    merged.cursorStyle = DEFAULT_SETTINGS.cursorStyle;
  if (!(BELL_STYLES as readonly string[]).includes(merged.bellStyle))
    merged.bellStyle = DEFAULT_SETTINGS.bellStyle;
  if (typeof merged.cursorBlink !== "boolean")
    merged.cursorBlink = DEFAULT_SETTINGS.cursorBlink;
  // Junk in settings.json must not reach Rust (NaN → null fails its i64 args).
  const ka = merged.sshKeepaliveSecs;
  if (!Number.isInteger(ka) || !(ka === 0 || (ka >= 5 && ka <= 600)))
    merged.sshKeepaliveSecs = DEFAULT_SETTINGS.sshKeepaliveSecs;
  const ct = merged.sshConnectTimeoutSecs;
  if (!Number.isInteger(ct) || ct < 5 || ct > 60)
    merged.sshConnectTimeoutSecs = DEFAULT_SETTINGS.sshConnectTimeoutSecs;
  if (!SSH_TERMS.includes(merged.sshTerminalType))
    merged.sshTerminalType = DEFAULT_SETTINGS.sshTerminalType;
  if (typeof merged.sshAgentPath !== "string")
    merged.sshAgentPath = DEFAULT_SETTINGS.sshAgentPath;
  if (
    !(LOCK_IDLE_MINUTES as readonly number[]).includes(
      merged.lockAfterIdleMinutes,
    )
  )
    merged.lockAfterIdleMinutes = DEFAULT_SETTINGS.lockAfterIdleMinutes;
  const decisions: unknown = merged.agentForwardingDecisions;
  merged.agentForwardingDecisions =
    decisions && typeof decisions === "object" && !Array.isArray(decisions)
      ? Object.fromEntries(
          Object.entries(decisions).filter(([, v]) => typeof v === "boolean"),
        )
      : {};
  const approvals: unknown = merged.proxyCommandApprovals;
  merged.proxyCommandApprovals =
    approvals && typeof approvals === "object" && !Array.isArray(approvals)
      ? Object.fromEntries(
          Object.entries(approvals).filter(([, v]) => typeof v === "string"),
        )
      : {};
  const ports: unknown = merged.serialPortChoices;
  merged.serialPortChoices =
    ports && typeof ports === "object" && !Array.isArray(ports)
      ? Object.fromEntries(
          Object.entries(ports).filter(([, v]) => typeof v === "string"),
        )
      : {};
  const schemes: unknown = merged.customSchemes;
  // One pass that stops at the cap: a corrupt file can hold any number of entries.
  const kept = new Map<string, ColorScheme>();
  for (const scheme of Array.isArray(schemes) ? schemes : []) {
    if (kept.size === MAX_SCHEMES) break;
    if (isColorScheme(scheme) && !kept.has(scheme.id))
      kept.set(scheme.id, scheme);
  }
  merged.customSchemes = [...kept.values()];
  const rules: unknown = merged.highlightRules;
  if (Array.isArray(rules)) {
    const keptRules = new Map<string, HighlightRule>();
    for (const rule of rules) {
      if (keptRules.size === MAX_HIGHLIGHT_RULES) break;
      if (isHighlightRule(rule) && !keptRules.has(rule.id))
        keptRules.set(rule.id, rule);
    }
    merged.highlightRules = [...keptRules.values()];
  } else merged.highlightRules = DEFAULT_SETTINGS.highlightRules;
  const choice: unknown = merged.terminalScheme;
  if (typeof choice !== "string" || !SCHEME_CHOICE.test(choice))
    merged.terminalScheme = "";
  const apps: unknown = merged.openWithApps;
  merged.openWithApps =
    apps && typeof apps === "object" && !Array.isArray(apps)
      ? Object.fromEntries(
          Object.entries(apps).filter(([, v]) => typeof v === "string"),
        )
      : {};
  return merged;
}

function parseValue(key: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (
    key === "agentForwardingDecisions" ||
    key === "proxyCommandApprovals" ||
    key === "serialPortChoices" ||
    key === "openWithApps" ||
    key === "customSchemes" ||
    key === "terminalScheme" ||
    key === "highlightRules"
  )
    return value; // validated in mergeSettings
  if (
    key === "fontSize" ||
    key === "scrollback" ||
    key === "sshKeepaliveSecs" ||
    key === "sshConnectTimeoutSecs" ||
    key === "lockAfterIdleMinutes"
  ) {
    return typeof value === "number"
      ? value
      : Number.parseInt(String(value), 10);
  }
  if (
    key === "cursorBlink" ||
    key === "recordTerminalOutput" ||
    key === "trustNewHosts" ||
    key === "lockOnSystemLock" ||
    key === "sharePresence" ||
    key === "highlightEnabled" ||
    key === "autosuggestEnabled" ||
    key === "suggestInstalledCommands"
  ) {
    return typeof value === "boolean" ? value : value === "true";
  }
  return String(value);
}

let saving = Promise.resolve();

// initSettings is started without awaiting, so readers of saved values wait on this.
let markLoaded = () => {};
const loaded = new Promise<void>((resolve) => {
  markLoaded = resolve;
});

interface SettingsState {
  settings: AppSettings;
  isLoading: boolean;
  isLoaded: boolean;
  initSettings: () => Promise<void>;
  /** Resolves once saved settings have loaded the first time. */
  whenLoaded: () => Promise<void>;
  updateSetting: <K extends keyof AppSettings>(
    key: K,
    value: AppSettings[K],
  ) => Promise<void>;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  isLoading: false,
  isLoaded: false,
  whenLoaded: () => loaded,

  initSettings: async () => {
    set({ isLoading: true });
    let saved: Partial<AppSettings> | null = null;
    try {
      const store = await load(STORE_KEY, { autoSave: false });
      const all = (await store.entries()) as [string, unknown][];
      saved = {};
      for (const [key, value] of all) {
        const parsed = parseValue(key, value);
        if (parsed !== null && key in DEFAULT_SETTINGS) {
          (saved as Record<string, unknown>)[key] = parsed;
        }
      }
    } catch {
      saved = null;
    }
    const settings = mergeSettings(saved);
    set({ settings, isLoading: false, isLoaded: true });
    markLoaded();
    pushTrustNewHosts(settings.trustNewHosts);
    pushSshDefaults(settings);
    void pushProxyCommandApprovals(settings.proxyCommandApprovals);
  },

  updateSetting: async (key, value) => {
    const next = { ...get().settings, [key]: value };
    set({ settings: next });
    if (key.startsWith("ssh")) pushSshDefaults(next);
    if (key === "trustNewHosts") pushTrustNewHosts(value as boolean);
    // Awaited: a connect right after an approval must find it already in Rust.
    if (key === "proxyCommandApprovals")
      await pushProxyCommandApprovals(value as Record<string, string>);
    // One write at a time: overlapping writes can reach the store out of order and leave
    // an older value saved (e.g. a keyword typed quickly).
    const write = saving.then(async () => {
      try {
        const store = await load(STORE_KEY, { autoSave: false });
        await store.set(key, value);
        await store.save();
      } catch {
        // best-effort: the in-memory value still applies for this session
      }
    });
    saving = write;
    await write;
  },
}));
