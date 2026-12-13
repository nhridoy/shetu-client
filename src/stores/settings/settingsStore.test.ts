import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  entries: [] as [string, unknown][],
  set: vi.fn(async (_key: string, _value: unknown) => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    entries: async () => mocks.entries,
    set: (key: string, value: unknown) => mocks.set(key, value),
    save: async () => {},
  }),
}));

import { DEFAULT_HIGHLIGHT_RULES } from "@/lib/terminal/highlight";
import { useSettingsStore } from "./settingsStore";

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.entries = [];
  mocks.set.mockClear();
});

describe("terminal recording setting", () => {
  it("starts disabled so terminal output is never recorded without opt-in", () => {
    expect(useSettingsStore.getState().settings.recordTerminalOutput).toBe(
      false,
    );
  });
});

describe("trust new hosts setting", () => {
  it("starts disabled", () => {
    expect(useSettingsStore.getState().settings.trustNewHosts).toBe(false);
  });

  it("pushes the saved value to Rust on init", async () => {
    mocks.entries = [["trustNewHosts", "true"]];
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings.trustNewHosts).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("set_trust_new_hosts", {
      enabled: true,
    });
  });

  it("pushes changes to Rust", async () => {
    await useSettingsStore.getState().updateSetting("trustNewHosts", false);
    expect(mocks.invoke).toHaveBeenCalledWith("set_trust_new_hosts", {
      enabled: false,
    });
  });
});

describe("ssh defaults", () => {
  it("initSettings pushes SSH defaults", async () => {
    await useSettingsStore.getState().initSettings();
    expect(mocks.invoke).toHaveBeenCalledWith("set_ssh_defaults", {
      keepaliveSecs: 30,
      connectTimeoutSecs: 10,
      term: "xterm-256color",
      agentPath: "",
    });
  });

  it("updateSetting sshKeepaliveSecs pushes the new value", async () => {
    await useSettingsStore.getState().updateSetting("sshKeepaliveSecs", 60);
    expect(mocks.invoke).toHaveBeenCalledWith("set_ssh_defaults", {
      keepaliveSecs: 60,
      connectTimeoutSecs: 10,
      term: "xterm-256color",
      agentPath: "",
    });
  });

  it("falls back to defaults for junk saved ssh numbers", async () => {
    mocks.entries = [
      ["sshKeepaliveSecs", "abc"],
      ["sshConnectTimeoutSecs", 20],
    ];
    await useSettingsStore.getState().initSettings();
    expect(mocks.invoke).toHaveBeenCalledWith("set_ssh_defaults", {
      keepaliveSecs: 30,
      connectTimeoutSecs: 20,
      term: "xterm-256color",
      agentPath: "",
    });
  });

  it("falls back to the default keepalive for a non-integer saved value", async () => {
    mocks.entries = [
      ["sshKeepaliveSecs", 30.5],
      ["sshConnectTimeoutSecs", 20],
      ["sshTerminalType", "vt100"],
    ];
    await useSettingsStore.getState().initSettings();
    expect(mocks.invoke).toHaveBeenCalledWith("set_ssh_defaults", {
      keepaliveSecs: 30,
      connectTimeoutSecs: 20,
      term: "vt100",
      agentPath: "",
    });
  });

  it("falls back to xterm-256color for an unknown saved terminal type", async () => {
    mocks.entries = [["sshTerminalType", "foo"]];
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings.sshTerminalType).toBe(
      "xterm-256color",
    );
    expect(mocks.invoke).toHaveBeenCalledWith("set_ssh_defaults", {
      keepaliveSecs: 30,
      connectTimeoutSecs: 10,
      term: "xterm-256color",
      agentPath: "",
    });
  });

  it("updateSetting sshAgentPath pushes it", async () => {
    await useSettingsStore
      .getState()
      .updateSetting("sshAgentPath", "/run/user/1000/1p.sock");
    expect(mocks.invoke).toHaveBeenCalledWith("set_ssh_defaults", {
      keepaliveSecs: 30,
      connectTimeoutSecs: 10,
      term: "xterm-256color",
      agentPath: "/run/user/1000/1p.sock",
    });
  });
});

describe("agent forwarding decisions", () => {
  it("defaults to no decisions", async () => {
    await useSettingsStore.getState().initSettings();
    expect(
      useSettingsStore.getState().settings.agentForwardingDecisions,
    ).toEqual({});
  });

  it("keeps boolean decisions and drops junk", async () => {
    mocks.entries = [
      ["agentForwardingDecisions", { h1: true, h2: false, h3: "yes", h4: 1 }],
    ];
    await useSettingsStore.getState().initSettings();
    expect(
      useSettingsStore.getState().settings.agentForwardingDecisions,
    ).toEqual({ h1: true, h2: false });
  });

  it.each([["not an object"], [[true]], [42]])(
    "falls back to no decisions for %j",
    async (junk) => {
      mocks.entries = [["agentForwardingDecisions", junk]];
      await useSettingsStore.getState().initSettings();
      expect(
        useSettingsStore.getState().settings.agentForwardingDecisions,
      ).toEqual({});
    },
  );

  it("lock_settings_default_and_clamp", async () => {
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings).toMatchObject({
      lockAfterIdleMinutes: 0,
      lockOnSystemLock: true,
    });
    mocks.entries = [
      ["lockAfterIdleMinutes", 7],
      ["lockOnSystemLock", "false"],
    ];
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings).toMatchObject({
      lockAfterIdleMinutes: 0,
      lockOnSystemLock: false,
    });
    mocks.entries = [["lockAfterIdleMinutes", "15"]];
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings.lockAfterIdleMinutes).toBe(15);
  });
});

describe("proxy command approvals", () => {
  it("defaults to none and pushes the saved ones to Rust on init", async () => {
    mocks.entries = [
      ["proxyCommandApprovals", { p1: "cloudflared access ssh", junk: 5 }],
    ];
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings.proxyCommandApprovals).toEqual({
      p1: "cloudflared access ssh",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("set_proxy_command_approvals", {
      approvals: { p1: "cloudflared access ssh" },
    });
  });

  it("pushes changes to Rust", async () => {
    await useSettingsStore
      .getState()
      .updateSetting("proxyCommandApprovals", { p2: "ssh -W %h:%p jump" });
    expect(mocks.invoke).toHaveBeenCalledWith("set_proxy_command_approvals", {
      approvals: { p2: "ssh -W %h:%p jump" },
    });
  });

  it("an approval reaches Rust before updateSetting resolves", async () => {
    let landed = false;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "set_proxy_command_approvals") {
        await new Promise((r) => setTimeout(r, 20));
        landed = true;
      }
    });
    await useSettingsStore
      .getState()
      .updateSetting("proxyCommandApprovals", { p3: "nc %h %p" });
    expect(landed).toBe(true);
  });
});

describe("terminal color schemes", () => {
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

  it("follows the app theme and has no custom schemes by default", async () => {
    await useSettingsStore.getState().initSettings();
    const { terminalScheme, customSchemes } =
      useSettingsStore.getState().settings;
    expect(terminalScheme).toBe("");
    expect(customSchemes).toEqual([]);
  });

  it("keeps valid saved schemes, drops junk and repeated ids", async () => {
    mocks.entries = [
      ["terminalScheme", "custom:c1"],
      [
        "customSchemes",
        [
          scheme,
          { ...scheme, red: "red" },
          { ...scheme, name: "Again" },
          "junk",
        ],
      ],
    ];
    await useSettingsStore.getState().initSettings();
    const { terminalScheme, customSchemes } =
      useSettingsStore.getState().settings;
    expect(terminalScheme).toBe("custom:c1");
    expect(customSchemes).toEqual([scheme]);
  });

  it("keeps the first 50 of a huge saved list without scanning it over and over", async () => {
    const huge = Array.from({ length: 100_000 }, (_, i) => ({
      ...scheme,
      id: `s${i}`,
    }));
    mocks.entries = [["customSchemes", huge]];
    const started = Date.now();
    await useSettingsStore.getState().initSettings();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(
      useSettingsStore.getState().settings.customSchemes.map((s) => s.id),
    ).toEqual(huge.slice(0, 50).map((s) => s.id));
  });

  it.each([[{ not: "a list" }], [42]])(
    "falls back to no schemes for %j",
    async (junk) => {
      mocks.entries = [
        ["customSchemes", junk],
        ["terminalScheme", { not: "a string" }],
      ];
      await useSettingsStore.getState().initSettings();
      const { terminalScheme, customSchemes } =
        useSettingsStore.getState().settings;
      expect(customSchemes).toEqual([]);
      expect(terminalScheme).toBe("");
    },
  );
});

describe("saving", () => {
  it("writes edits in order, so an older value can't land last", async () => {
    let release = () => {};
    mocks.set.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const { updateSetting } = useSettingsStore.getState();
    const first = updateSetting("scrollback", 2000);
    const second = updateSetting("scrollback", 3000);
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.set).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(mocks.set.mock.calls.map((c) => c[1])).toEqual([2000, 3000]);
  });
});

describe("keyword highlighting settings", () => {
  const rule = {
    id: "k1",
    pattern: "boom",
    regex: false,
    caseSensitive: false,
    color: "#ff0000",
    notify: true,
  };

  it("is off with the default rules", async () => {
    await useSettingsStore.getState().initSettings();
    const { highlightEnabled, highlightRules } =
      useSettingsStore.getState().settings;
    expect(highlightEnabled).toBe(false);
    expect(highlightRules).toEqual(DEFAULT_HIGHLIGHT_RULES);
  });

  it("keeps valid saved rules, drops junk and repeated ids, caps at 50", async () => {
    mocks.entries = [
      ["highlightEnabled", true],
      [
        "highlightRules",
        [
          rule,
          { ...rule, color: "red" },
          { ...rule, pattern: "again" },
          "junk",
          ...Array.from({ length: 100 }, (_, i) => ({ ...rule, id: `r${i}` })),
        ],
      ],
    ];
    await useSettingsStore.getState().initSettings();
    const { highlightEnabled, highlightRules } =
      useSettingsStore.getState().settings;
    expect(highlightEnabled).toBe(true);
    expect(highlightRules).toEqual([
      rule,
      ...Array.from({ length: 49 }, (_, i) => ({ ...rule, id: `r${i}` })),
    ]);
  });

  it("keeps an empty saved list and falls back to defaults for junk", async () => {
    mocks.entries = [["highlightRules", []]];
    await useSettingsStore.getState().initSettings();
    expect(useSettingsStore.getState().settings.highlightRules).toEqual([]);
    mocks.entries = [
      ["highlightRules", { not: "a list" }],
      ["highlightEnabled", "maybe"],
    ];
    await useSettingsStore.getState().initSettings();
    const { highlightEnabled, highlightRules } =
      useSettingsStore.getState().settings;
    expect(highlightRules).toEqual(DEFAULT_HIGHLIGHT_RULES);
    expect(highlightEnabled).toBe(false);
  });
});

describe("terminal appearance values", () => {
  it("falls back to defaults for values xterm would refuse", async () => {
    mocks.entries = [
      ["cursorStyle", "beam"],
      ["scrollback", -1],
      ["fontSize", "abc"],
      ["fontFamily", "Comic Sans"],
      ["bellStyle", "loud"],
    ];
    await useSettingsStore.getState().initSettings();
    const s = useSettingsStore.getState().settings;
    expect(s.cursorStyle).toBe("block");
    expect(s.scrollback).toBe(10000);
    expect(s.fontSize).toBe(14);
    expect(s.fontFamily).toBe("JetBrains Mono");
    expect(s.bellStyle).toBe("none");
  });
});
