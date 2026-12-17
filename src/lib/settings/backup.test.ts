// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    entries: async () => [],
    get: async () => undefined,
    set: async () => {},
    save: async () => {},
  }),
}));

import { SHORTCUTS } from "@/lib/shortcuts/registry";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import {
  effectiveBinding,
  findConflicts,
  useShortcutStore,
} from "@/stores/shortcuts/shortcutStore";
import { useThemeStore } from "@/stores/themeStore";
import { applyBackup, buildBackup } from "./backup";

const defaults = useSettingsStore.getState().settings;
beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  useSettingsStore.setState({ settings: { ...defaults } });
  useShortcutStore.setState({ overrides: {} });
  useThemeStore.setState({ currentTheme: "dark" });
});

describe("buildBackup", () => {
  it("carries portable settings, the theme and shortcuts, never device approvals", () => {
    useSettingsStore.setState({
      settings: {
        ...defaults,
        fontSize: 16,
        trustNewHosts: true,
        recordTerminalOutput: true,
        sshAgentPath: "/tmp/agent.sock",
        proxyCommandApprovals: { h1: "nc %h %p" },
        agentForwardingDecisions: { h1: true },
        serialPortChoices: { h1: "/dev/ttyUSB0" },
        openWithApps: { txt: "code" },
      },
    });
    useThemeStore.setState({ currentTheme: "nord" });
    useShortcutStore.setState({ overrides: { "app.lock": "ctrl+alt+l" } });
    const b = buildBackup();
    expect(b.app).toBe("shetu");
    expect(b.version).toBe(1);
    expect(b.theme).toBe("nord");
    expect(b.shortcuts).toEqual({ "app.lock": "ctrl+alt+l" });
    expect(b.settings.fontSize).toBe(16);
    for (const key of [
      "trustNewHosts",
      "recordTerminalOutput",
      "sshAgentPath",
      "proxyCommandApprovals",
      "agentForwardingDecisions",
      "serialPortChoices",
      "openWithApps",
      "theme",
      "lockAfterIdleMinutes",
      "lockOnSystemLock",
    ])
      expect(b.settings).not.toHaveProperty(key);
  });
});

describe("terminal color schemes in a backup", () => {
  const scheme = {
    id: "c1",
    name: "Mine",
    ...Object.fromEntries(
      [
        "background",
        "foreground",
        "cursor",
        "selection",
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
      ].map((key) => [key, "#123456"]),
    ),
  };

  it("exports the choice and the custom schemes", () => {
    useSettingsStore.setState({
      settings: {
        ...defaults,
        terminalScheme: "custom:c1",
        customSchemes: [scheme] as never,
      },
    });
    const b = buildBackup();
    expect(b.settings.terminalScheme).toBe("custom:c1");
    expect(b.settings.customSchemes).toEqual([scheme]);
  });

  it("imports valid schemes and skips a list with a bad one", async () => {
    await applyBackup({
      app: "shetu",
      version: 1,
      settings: { terminalScheme: "custom:c1", customSchemes: [scheme] },
      shortcuts: {},
    });
    let s = useSettingsStore.getState().settings;
    expect(s.terminalScheme).toBe("custom:c1");
    expect(s.customSchemes).toEqual([scheme]);

    const result = await applyBackup({
      app: "shetu",
      version: 1,
      settings: {
        terminalScheme: "nope",
        customSchemes: [scheme, { ...scheme, id: "c2", red: "red" }],
      },
      shortcuts: {},
    });
    s = useSettingsStore.getState().settings;
    expect(s.customSchemes).toEqual([scheme]);
    expect(s.terminalScheme).toBe("custom:c1");
    expect(result.skipped).toBe(2);
  });
});

describe("keyword highlighting backup", () => {
  const rule = {
    id: "k1",
    pattern: "boom",
    regex: true,
    caseSensitive: true,
    color: "#00ff00",
    notify: false,
  };

  it("round-trips the switch and rules and skips a list with a bad rule", async () => {
    useSettingsStore.setState({
      settings: { ...defaults, highlightEnabled: true, highlightRules: [rule] },
    });
    const b = buildBackup();
    expect(b.settings.highlightEnabled).toBe(true);
    expect(b.settings.highlightRules).toEqual([rule]);

    const result = await applyBackup({
      app: "shetu",
      version: 1,
      settings: {
        highlightEnabled: "yes" as never,
        highlightRules: [rule, { ...rule, id: "k2", color: "green" }],
      },
      shortcuts: {},
    });
    expect(result.skipped).toBe(2);
    expect(useSettingsStore.getState().settings.highlightRules).toEqual([rule]);
  });
});

describe("command suggestions in backups", () => {
  it("round-trips the switch and skips a value that isn't a switch", async () => {
    useSettingsStore.setState({
      settings: { ...defaults, autosuggestEnabled: false },
    });
    expect(buildBackup().settings.autosuggestEnabled).toBe(false);
    const result = await applyBackup({
      app: "shetu",
      version: 1,
      settings: { autosuggestEnabled: "no" as never },
      shortcuts: {},
    });
    expect(result.skipped).toBe(1);
    expect(useSettingsStore.getState().settings.autosuggestEnabled).toBe(false);
  });

  it("round-trips the installed-programs switch", async () => {
    useSettingsStore.setState({
      settings: { ...defaults, suggestInstalledCommands: true },
    });
    expect(buildBackup().settings.suggestInstalledCommands).toBe(true);
    useSettingsStore.setState({ settings: { ...defaults } });
    await applyBackup({
      app: "shetu",
      version: 1,
      settings: { suggestInstalledCommands: true },
      shortcuts: {},
    });
    expect(useSettingsStore.getState().settings.suggestInstalledCommands).toBe(
      true,
    );
  });
});

describe("applyBackup", () => {
  it("applies valid values and skips invalid ones", async () => {
    const result = await applyBackup({
      app: "shetu",
      version: 1,
      theme: "nope",
      settings: {
        fontSize: 18,
        scrollback: 5000,
        cursorStyle: "x",
        bellStyle: "visual",
        sshKeepaliveSecs: 3,
        trustNewHosts: true,
      },
      shortcuts: { "app.lock": "ctrl+alt+l", "no.such": "ctrl+x" },
    });
    const s = useSettingsStore.getState().settings;
    expect(s.fontSize).toBe(18);
    expect(s.scrollback).toBe(5000);
    expect(s.bellStyle).toBe("visual");
    expect(s.cursorStyle).toBe(defaults.cursorStyle);
    expect(s.sshKeepaliveSecs).toBe(defaults.sshKeepaliveSecs);
    expect(s.trustNewHosts).toBe(false);
    expect(useThemeStore.getState().currentTheme).toBe("dark");
    expect(useShortcutStore.getState().overrides).toEqual({
      "app.lock": "ctrl+alt+l",
    });
    // fontSize, scrollback, bellStyle, 1 shortcut; cursorStyle, keepalive,
    // trustNewHosts (not portable), theme, unknown shortcut skipped.
    expect(result).toEqual({ applied: 4, skipped: 5 });
  });

  it("replaces existing shortcut overrides so the result matches the file", async () => {
    useShortcutStore.setState({ overrides: { "app.settings": "ctrl+alt+s" } });
    useThemeStore.setState({ currentTheme: "dark" });
    await applyBackup({
      app: "shetu",
      version: 1,
      theme: "nord",
      shortcuts: {},
    });
    expect(useShortcutStore.getState().overrides).toEqual({});
    expect(useThemeStore.getState().currentTheme).toBe("nord");
  });

  it("ignores built-in object names instead of applying or crashing on them", async () => {
    const result = await applyBackup({
      app: "shetu",
      version: 1,
      theme: "toString",
      settings: JSON.parse(
        '{"toString":1,"constructor":1,"valueOf":1,"hasOwnProperty":1,"__proto__":1}',
      ),
    });
    expect(result).toEqual({ applied: 0, skipped: 6 });
    expect(useThemeStore.getState().currentTheme).toBe("dark");
    expect(useSettingsStore.getState().settings).toEqual(defaults);
  });

  it("leaves custom shortcuts alone when the file's shortcuts aren't an object", async () => {
    useShortcutStore.setState({ overrides: { "app.lock": "ctrl+alt+l" } });
    const result = await applyBackup({
      app: "shetu",
      version: 1,
      shortcuts: "x",
    });
    expect(useShortcutStore.getState().overrides).toEqual({
      "app.lock": "ctrl+alt+l",
    });
    expect(result).toEqual({ applied: 0, skipped: 1 });
  });

  it("drops an imported shortcut that clashes, but keeps a swap", async () => {
    const clash = await applyBackup({
      app: "shetu",
      version: 1,
      shortcuts: { "terminal.newTab": "ctrl+shift+w" },
    });
    expect(useShortcutStore.getState().overrides).toEqual({});
    expect(clash).toEqual({ applied: 0, skipped: 1 });
    const swap = await applyBackup({
      app: "shetu",
      version: 1,
      shortcuts: {
        "terminal.newTab": "ctrl+shift+w",
        "terminal.closePane": "ctrl+shift+t",
      },
    });
    expect(useShortcutStore.getState().overrides).toEqual({
      "terminal.newTab": "ctrl+shift+w",
      "terminal.closePane": "ctrl+shift+t",
    });
    expect(swap).toEqual({ applied: 2, skipped: 0 });
  });

  it("counts a settings section that isn't an object as skipped", async () => {
    const result = await applyBackup({
      app: "shetu",
      version: 1,
      settings: [],
      theme: "nord",
    });
    expect(result).toEqual({ applied: 1, skipped: 1 });
  });

  it("keeps custom shortcuts when the file has no shortcut this version knows", async () => {
    useShortcutStore.setState({ overrides: { "app.lock": "ctrl+alt+l" } });
    const result = await applyBackup({
      app: "shetu",
      version: 1,
      shortcuts: { "future.thing": "ctrl+x" },
    });
    expect(useShortcutStore.getState().overrides).toEqual({
      "app.lock": "ctrl+alt+l",
    });
    expect(result).toEqual({ applied: 0, skipped: 1 });
  });

  it("leaves no two shortcuts on one key after resetting clashes", async () => {
    await applyBackup({
      app: "shetu",
      version: 1,
      shortcuts: {
        "terminal.newTab": "ctrl+shift+w",
        "terminal.closePane": "ctrl+alt+l",
        "terminal.splitRight": "ctrl+alt+l",
      },
    });
    for (const d of SHORTCUTS)
      expect(findConflicts(d.id, effectiveBinding(d.id)), d.id).toEqual([]);
  });

  it("imports a flat file exported by older versions", async () => {
    const result = await applyBackup({
      theme: "nord",
      fontSize: 16,
      cursorBlink: false,
      bellStyle: "nope",
    });
    expect(useThemeStore.getState().currentTheme).toBe("nord");
    expect(useSettingsStore.getState().settings.fontSize).toBe(16);
    expect(useSettingsStore.getState().settings.cursorBlink).toBe(false);
    expect(result).toEqual({ applied: 3, skipped: 1 });
  });

  it("runs imports one at a time so two files never mix", async () => {
    await Promise.all([
      applyBackup({
        app: "shetu",
        version: 1,
        shortcuts: { "app.lock": "ctrl+alt+l" },
      }),
      applyBackup({
        app: "shetu",
        version: 1,
        shortcuts: { "terminal.newTab": "ctrl+alt+n" },
      }),
    ]);
    expect(useShortcutStore.getState().overrides).toEqual({
      "terminal.newTab": "ctrl+alt+n",
    });
  });

  it("rejects anything that isn't a Shetu settings file", async () => {
    for (const raw of [
      null,
      "x",
      [],
      {},
      { other: 1 },
      { app: "other" },
      { app: "shetu", version: 2 },
    ])
      await expect(applyBackup(raw)).rejects.toThrow(
        "Not a Shetu settings file",
      );
  });
});
