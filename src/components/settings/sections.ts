import {
  type Icon,
  InfoIcon,
  KeyboardIcon,
  LightningIcon,
  PaletteIcon,
  ShieldCheckIcon,
  TerminalWindowIcon,
  UserCircleIcon,
} from "@phosphor-icons/react";
import { CONTEXT_LABELS, SHORTCUTS } from "@/lib/shortcuts/registry";

export type SectionId =
  | "account"
  | "security"
  | "appearance"
  | "terminal"
  | "ssh"
  | "keyboard"
  | "about";

export const SECTIONS: { id: SectionId; label: string; icon: Icon }[] = [
  { id: "account", label: "Account", icon: UserCircleIcon },
  { id: "security", label: "Security", icon: ShieldCheckIcon },
  { id: "appearance", label: "Appearance", icon: PaletteIcon },
  { id: "terminal", label: "Terminal", icon: TerminalWindowIcon },
  { id: "ssh", label: "SSH", icon: LightningIcon },
  { id: "keyboard", label: "Keyboard", icon: KeyboardIcon },
  { id: "about", label: "About", icon: InfoIcon },
];

export interface IndexEntry {
  /** Matches the row's `data-setting` on its page. */
  id: string;
  section: SectionId;
  title: string;
  keywords?: string;
  /** Shown only when signed in to a sync server. */
  server?: boolean;
}

const e = (
  section: SectionId,
  id: string,
  title: string,
  keywords?: string,
  server?: boolean,
): IndexEntry => ({ id, section, title, keywords, server });

/** Every searchable row. SettingsView.test checks each one renders on its page. */
export const SETTINGS_INDEX: IndexEntry[] = [
  e("account", "profile", "Name and email", "profile full name"),
  e("account", "password", "Change password", "vault"),
  e("account", "delete-account", "Delete account", "remove close account"),
  e(
    "security",
    "two-factor",
    "Two-factor authentication",
    "2fa totp otp",
    true,
  ),
  e("security", "lockAfterIdleMinutes", "Lock after idle", "app lock timeout"),
  e("security", "lockOnSystemLock", "Lock on sleep or screen lock", "app lock"),
  e(
    "security",
    "alwaysAsk",
    "Ask for password every time",
    "auto-unlock remember",
  ),
  e("security", "devices", "Devices", "signed in computers", true),
  e(
    "security",
    "sharePresence",
    "Show my activity to teammates",
    "presence online team status",
    true,
  ),
  e(
    "security",
    "recent-activity",
    "Recent activity",
    "security events log",
    true,
  ),
  e("security", "close-sessions", "Close all sessions", "disconnect tabs"),
  e("appearance", "theme", "Theme", "colour color dark light"),
  e(
    "appearance",
    "terminalScheme",
    "Terminal color scheme",
    "colour palette ansi",
  ),
  e(
    "appearance",
    "customSchemes",
    "Custom color schemes",
    "import iterm2 itermcolors windows terminal",
  ),
  e("appearance", "fontFamily", "Font family", "typeface"),
  e("appearance", "fontSize", "Font size", "text zoom"),
  e("terminal", "cursorStyle", "Cursor style", "block underline bar"),
  e("terminal", "cursorBlink", "Blinking cursor", "blink"),
  e("terminal", "scrollback", "Scrollback", "history buffer lines"),
  e("terminal", "bellStyle", "Bell", "beep sound flash"),
  e(
    "terminal",
    "highlightEnabled",
    "Highlight keywords",
    "keyword highlighting triggers color error warning notify",
  ),
  e("terminal", "highlightRules", "Keywords", "highlight regex pattern"),
  e(
    "terminal",
    "autosuggestEnabled",
    "Suggest commands as you type",
    "autocomplete autosuggest completion suggestions history snippets",
  ),
  e(
    "terminal",
    "suggestInstalledCommands",
    "Suggest every installed program",
    "installed programs commands path binaries all",
  ),
  e("terminal", "commandHistory", "Command history", "clear forget commands"),
  e(
    "terminal",
    "recordTerminalOutput",
    "Record terminal output",
    "session recording",
  ),
  e("ssh", "sshKeepaliveSecs", "Keepalive interval", "idle timeout ping"),
  e("ssh", "sshConnectTimeoutSecs", "Connect timeout"),
  e("ssh", "sshTerminalType", "Terminal type", "TERM xterm vt100"),
  e("ssh", "sshAgentPath", "SSH agent socket", "SSH_AUTH_SOCK pageant"),
  e(
    "ssh",
    "trustNewHosts",
    "Trust new hosts automatically",
    "fingerprint host key",
  ),
  e("ssh", "known-hosts", "Known hosts", "fingerprint host key forget"),
  ...SHORTCUTS.map((d) =>
    e(
      "keyboard",
      `shortcut-${d.id}`,
      d.label,
      `shortcut ${CONTEXT_LABELS[d.context]}`,
    ),
  ),
  e("about", "updates", "App updates", "version release"),
  e("about", "export-settings", "Export settings", "backup"),
  e("about", "import-settings", "Import settings", "backup restore"),
  e("about", "export-logs", "Export logs", "troubleshooting debug"),
  e("about", "report-problem", "Report a problem", "bug issue github"),
];

/** Entries whose title or keywords contain every word of the query. */
export function searchSettings(
  query: string,
  serverAuthenticated: boolean,
): IndexEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return SETTINGS_INDEX.filter((entry) => {
    if (entry.server && !serverAuthenticated) return false;
    const hay = `${entry.title} ${entry.keywords ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
