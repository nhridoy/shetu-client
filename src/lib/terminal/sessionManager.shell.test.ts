// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

type KeyHandler = (e: KeyboardEvent) => boolean;
const m = vi.hoisted(() => ({
  shells: [] as {
    xterm: { keyHandler?: KeyHandler };
    onCommand: (c: string) => void;
    jump: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    input: () => string | null;
  }[],
  suggests: [] as {
    xterm: unknown;
    input: () => string | null;
    suggest: (p: string) => string | null;
    send: (t: string) => void;
    handleKey: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }[],
  record: vi.fn(),
  suggestCommand: vi.fn(
    (_key: string, _prefix: string): string | null => "git status",
  ),
  suggestSnippet: vi.fn(
    (_prefix: string): string | null => "docker compose up -d",
  ),
  snippetListeners: [] as (() => void)[],
  toast: vi.fn(),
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
    };
    m.shells.push(s);
    return s;
  },
}));
vi.mock("./autosuggest", () => ({
  attachAutosuggest: (
    xterm: unknown,
    opts: {
      input: () => string | null;
      suggest: (p: string) => string | null;
      send: (t: string) => void;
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
  suggestCommand: m.suggestCommand,
}));
vi.mock("./snippetSuggestions", () => ({
  suggestSnippet: m.suggestSnippet,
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
  setSettings({ autosuggestEnabled: true });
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

  it("suggests from the host's history and types into the session", () => {
    const { session, shell, suggest } = open();
    const s = suggest();
    expect(s?.input).toBe(shell.input);
    expect(s?.suggest("git st")).toBe("git status");
    expect(m.suggestCommand).toHaveBeenCalledWith("h1", "git st");
    session.send = vi.fn();
    s?.send("atus");
    expect(session.send).toHaveBeenCalledWith("atus");
  });

  it("falls back to snippets when the host's history has no match", () => {
    const { suggest } = open();
    const s = suggest();
    m.suggestCommand.mockReturnValueOnce(null);
    expect(s?.suggest("dock")).toBe("docker compose up -d");
    expect(m.suggestSnippet).toHaveBeenCalledWith("dock");
    expect(s?.suggest("git st")).toBe("git status");
  });

  it("redraws when snippets become ready", () => {
    const { suggest } = open();
    const s = suggest() as unknown as {
      onHistoryChange: (cb: () => void) => () => void;
    };
    const redraw = vi.fn();
    m.snippetListeners.length = 0;
    s.onHistoryChange(redraw);
    for (const cb of m.snippetListeners) cb();
    expect(redraw).toHaveBeenCalled();
  });

  it("gives the suggestion the first look at a key", () => {
    const { session, suggest } = open();
    const handler = (session.xterm as unknown as { keyHandler: KeyHandler })
      .keyHandler;
    const e = new KeyboardEvent("keydown", { key: "ArrowRight" });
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

  it("jumps to a prompt, or explains how to get marks", () => {
    const { session, shell } = open();
    shell.jump.mockReturnValueOnce(true);
    jumpToCommand(session.params.paneId, -1);
    expect(shell.jump).toHaveBeenCalledWith(-1);
    expect(m.toast).not.toHaveBeenCalled();
    jumpToCommand(session.params.paneId, 1);
    expect(m.toast).toHaveBeenCalledWith(
      "No commands marked yet",
      expect.objectContaining({ id: "shell-marks" }),
    );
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
