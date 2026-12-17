// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

type KeyHandler = (e: KeyboardEvent) => boolean;
const m = vi.hoisted(() => ({
  shells: [] as {
    xterm: { keyHandler?: KeyHandler };
    onCommand: (c: string) => void;
    readTyped?: () => boolean;
    jump: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    input: () => string | null;
  }[],
  suggests: [] as {
    xterm: unknown;
    container: HTMLElement;
    input: () => string | null;
    suggest: (p: string) => unknown[];
    send: (t: string) => void;
    onSourcesChange: (cb: () => void) => () => void;
    onSubmit?: () => void;
    handleKey: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }[],
  record: vi.fn(),
  suggest: vi.fn((_key: string, _prefix: string): unknown[] => [
    { text: "git status", source: "history" },
  ]),
  snippetListeners: [] as (() => void)[],
  historyListeners: [] as (() => void)[],
  toast: vi.fn(),
  cwd: "~/src" as string | null,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(() => Promise.reject(new Error("no store in tests"))),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(m.toast, { warning: vi.fn() }),
}));
vi.mock("./shellIntegration", () => ({
  attachShellIntegration: (
    xterm: { keyHandler?: KeyHandler },
    opts: { onCommand: (c: string) => void },
  ) => {
    const s = {
      xterm,
      ...opts,
      jump: vi.fn(() => false),
      dispose: vi.fn(),
      input: () => "git st",
      cwd: () => m.cwd,
    };
    m.shells.push(s);
    return s;
  },
}));
vi.mock("./suggestMenu", () => ({
  attachSuggestMenu: (
    xterm: unknown,
    opts: {
      container: HTMLElement;
      input: () => string | null;
      suggest: (p: string) => unknown[];
      send: (t: string) => void;
      onSourcesChange: (cb: () => void) => () => void;
    },
  ) => {
    const s = {
      xterm,
      ...opts,
      handleKey: vi.fn(() => false),
      dispose: vi.fn(),
    };
    m.suggests.push(s);
    return s;
  },
}));
vi.mock("./commandHistory", async (real) => ({
  ...(await real<typeof import("./commandHistory")>()),
  recordCommand: m.record,
  onHistoryChange: (cb: () => void) => {
    m.historyListeners.push(cb);
    return () => {};
  },
}));
vi.mock("./suggestions", () => ({ suggest: m.suggest }));
vi.mock("./snippetSuggestions", () => ({
  onSnippetsChange: (cb: () => void) => {
    m.snippetListeners.push(cb);
    return () => {};
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    keyHandler?: KeyHandler;
    buffer = { active: { baseY: 0, viewportY: 0 } };
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
    }
    loadAddon() {}
    attachCustomKeyEventHandler(h: KeyHandler) {
      this.keyHandler = h;
    }
    onBell() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));

import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import {
  destroySession,
  focusedPaneId,
  getOrCreateSession,
  jumpToCommand,
  type SessionParams,
} from "./sessionManager";

function setSettings(
  patch: Partial<ReturnType<typeof useSettingsStore.getState>["settings"]>,
) {
  const { settings } = useSettingsStore.getState();
  useSettingsStore.setState({ settings: { ...settings, ...patch } });
}

let pane = 0;
const open = (params: Partial<SessionParams> = {}) => {
  const session = getOrCreateSession({
    paneId: `sh${++pane}`,
    tabId: "t",
    hostId: "h1",
    hostName: "web-1",
    ...params,
  });
  const shell = m.shells.find((s) => s.xterm === session.xterm);
  const suggest = () =>
    m.suggests.filter((s) => s.xterm === session.xterm).at(-1);
  if (!shell) throw new Error("no shell integration");
  return { session, shell, suggest };
};

afterEach(() => {
  setSettings({ autosuggestEnabled: true, suggestInstalledCommands: false });
  m.record.mockClear();
  m.toast.mockClear();
});

describe("shell integration in sessions", () => {
  it("records finished commands under the host", () => {
    const { shell } = open();
    shell.onCommand("ls -la");
    expect(m.record).toHaveBeenCalledWith("h1", "ls -la");
  });

  it("keeps local shells' commands together", () => {
    const { shell } = open({ hostId: "local_5", connectionType: "local" });
    shell.onCommand("make");
    expect(m.record).toHaveBeenCalledWith("local", "make");
  });

  it("saves nothing while suggestions are off", () => {
    const { shell } = open();
    setSettings({ autosuggestEnabled: false });
    shell.onCommand("ls -la");
    expect(m.record).not.toHaveBeenCalled();
  });

  it("reads typed commands in SSH and local shells, not on serial or Telnet", () => {
    expect(open().shell.readTyped?.()).toBe(true);
    expect(open({ connectionType: "local" }).shell.readTyped?.()).toBe(true);
    expect(open({ connectionType: "serial" }).shell.readTyped?.()).toBe(false);
    expect(open({ connectionType: "telnet" }).shell.readTyped?.()).toBe(false);
  });

  it("stops reading typed keys once a saved host turns out to be Telnet", () => {
    const { session, shell } = open();
    session.params.connectionType = "telnet";
    expect(shell.readTyped?.()).toBe(false);
  });

  it("lists suggestions for the host in the pane and types into the session", () => {
    const { session, shell, suggest } = open();
    const s = suggest();
    expect(s?.container).toBe(session.container);
    expect(s?.input).toBe(shell.input);
    expect(s?.suggest("git st")).toEqual([
      { text: "git status", source: "history" },
    ]);
    expect(m.suggest).toHaveBeenCalledWith("h1", "git st", [], []);
    session.send = vi.fn();
    s?.send("atus");
    expect(session.send).toHaveBeenCalledWith("atus");
  });

  it("offers paths listed in the pane's own session", async () => {
    vi.mocked(invoke).mockResolvedValue([{ name: "app", dir: true }]);
    const { session, suggest } = open();
    const s = suggest();
    const redraw = vi.fn();
    s?.onSourcesChange(redraw);
    s?.suggest("cd ");
    await vi.waitFor(() => expect(redraw).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith("shell_list_dir", {
      sessionId: session.params.paneId,
      cwd: "~/src",
      dir: "",
    });
    s?.suggest("cd ");
    expect(m.suggest).toHaveBeenLastCalledWith(
      "h1",
      "cd ",
      [expect.objectContaining({ text: "cd app/", source: "folder" })],
      [],
    );
  });

  it("lists a local shell's paths without a folder from its prompt", async () => {
    vi.mocked(invoke).mockResolvedValue([]);
    m.cwd = null;
    const { suggest } = open({ hostId: "local_5", connectionType: "local" });
    suggest()?.suggest("cd ");
    m.cwd = "~/src";
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("shell_list_dir", {
        sessionId: expect.any(String),
        cwd: null,
        dir: "",
      }),
    );
  });

  it("lists paths again once a command is sent", async () => {
    vi.mocked(invoke).mockResolvedValue([]);
    vi.mocked(invoke).mockClear();
    const { suggest } = open({ hostId: "local_5", connectionType: "local" });
    const s = suggest();
    const redraw = vi.fn();
    s?.onSourcesChange(redraw);
    s?.suggest("ls ");
    await vi.waitFor(() => expect(redraw).toHaveBeenCalled());
    s?.onSubmit?.();
    s?.suggest("ls ");
    await vi.waitFor(() =>
      expect(
        vi.mocked(invoke).mock.calls.filter((c) => c[0] === "shell_list_dir"),
      ).toHaveLength(2),
    );
  });

  it("offers no paths on serial or Telnet", () => {
    vi.mocked(invoke).mockClear();
    const { session, suggest } = open();
    session.params.connectionType = "telnet";
    suggest()?.suggest("cd ");
    expect(invoke).not.toHaveBeenCalledWith(
      "shell_list_dir",
      expect.anything(),
    );
    expect(m.suggest).toHaveBeenLastCalledWith("h1", "cd ", [], []);
  });

  it("lists no programs while that setting is off", async () => {
    vi.mocked(invoke).mockClear();
    const { suggest } = open({ hostId: "local_5", connectionType: "local" });
    suggest()?.suggest("cla");
    await vi.dynamicImportSettled();
    await new Promise((r) => setTimeout(r));
    expect(invoke).not.toHaveBeenCalledWith(
      "shell_list_commands",
      expect.anything(),
    );
    expect(m.suggest).toHaveBeenLastCalledWith("local", "cla", [], []);
  });

  it("offers the programs installed where the pane's shell runs", async () => {
    setSettings({ suggestInstalledCommands: true });
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === "shell_list_commands" ? ["claude"] : [],
    );
    const { session, suggest } = open({
      hostId: "local_5",
      connectionType: "local",
    });
    const s = suggest();
    const redraw = vi.fn();
    s?.onSourcesChange(redraw);
    s?.suggest("cla");
    await vi.waitFor(() => expect(redraw).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith("shell_list_commands", {
      sessionId: session.params.paneId,
    });
    s?.suggest("cla");
    expect(m.suggest).toHaveBeenLastCalledWith("local", "cla", [], ["claude"]);
  });

  it("lists no programs on serial or Telnet", () => {
    setSettings({ suggestInstalledCommands: true });
    vi.mocked(invoke).mockClear();
    const { suggest } = open({ connectionType: "serial" });
    suggest()?.suggest("cla");
    expect(invoke).not.toHaveBeenCalledWith(
      "shell_list_commands",
      expect.anything(),
    );
    expect(m.suggest).toHaveBeenLastCalledWith("h1", "cla", [], []);
  });

  it("redraws when history or snippets arrive", () => {
    const { suggest } = open();
    const redraw = vi.fn();
    m.snippetListeners.length = 0;
    m.historyListeners.length = 0;
    suggest()?.onSourcesChange(redraw);
    for (const cb of m.snippetListeners) cb();
    for (const cb of m.historyListeners) cb();
    expect(redraw).toHaveBeenCalledTimes(2);
  });

  it("gives the list the first look at a key", () => {
    const { session, suggest } = open();
    const handler = (session.xterm as unknown as { keyHandler: KeyHandler })
      .keyHandler;
    const e = new KeyboardEvent("keydown", { key: "Tab" });
    suggest()?.handleKey.mockReturnValueOnce(true);
    expect(handler(e)).toBe(false);
    expect(handler(e)).toBe(true);
  });

  it("stops and starts suggestions with the setting", () => {
    const { suggest } = open();
    const first = suggest();
    setSettings({ autosuggestEnabled: false });
    expect(first?.dispose).toHaveBeenCalled();
    setSettings({ autosuggestEnabled: true });
    expect(suggest()).not.toBe(first);
  });

  it("jumps to a prompt, or says there are none yet", () => {
    const { session, shell } = open();
    shell.jump.mockReturnValueOnce(true);
    jumpToCommand(session.params.paneId, -1);
    expect(shell.jump).toHaveBeenCalledWith(-1);
    expect(m.toast).not.toHaveBeenCalled();
    jumpToCommand(session.params.paneId, 1);
    expect(m.toast).toHaveBeenCalledWith("No commands in this pane yet", {
      id: "shell-marks",
    });
  });

  it("knows which pane's terminal has keyboard focus", () => {
    const { session } = open();
    expect(focusedPaneId()).toBeNull();
    const textarea = session.container.appendChild(
      document.createElement("textarea"),
    );
    document.body.appendChild(session.container);
    textarea.focus();
    expect(focusedPaneId()).toBe(session.params.paneId);
    session.container.remove();
  });

  it("stops both when the pane closes", async () => {
    const { session, shell, suggest } = open();
    const s = suggest();
    await destroySession(session.params.paneId);
    expect(shell.dispose).toHaveBeenCalled();
    expect(s?.dispose).toHaveBeenCalled();
  });
});
