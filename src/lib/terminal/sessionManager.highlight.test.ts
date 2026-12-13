// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  attached: [] as {
    xterm: unknown;
    rules: unknown;
    onNotify: (line: string) => void;
    refresh: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }[],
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
vi.mock("./highlight", async (real) => ({
  ...(await real<typeof import("./highlight")>()),
  attachHighlighter: (
    xterm: unknown,
    opts: { rules: unknown; onNotify: (line: string) => void },
  ) => {
    const h = { xterm, ...opts, refresh: vi.fn(), dispose: vi.fn() };
    m.attached.push(h);
    return h;
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    buffer = { active: { baseY: 0, viewportY: 0 } };
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
    }
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onBell() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("./shellIntegration");
vi.mock("./autosuggest");

import { useSettingsStore } from "@/stores/settings/settingsStore";
import type { HighlightRule } from "./highlight";
import { destroySession, getOrCreateSession } from "./sessionManager";

function setSettings(
  patch: Partial<ReturnType<typeof useSettingsStore.getState>["settings"]>,
) {
  const { settings } = useSettingsStore.getState();
  useSettingsStore.setState({ settings: { ...settings, ...patch } });
}

const rule: HighlightRule = {
  id: "r",
  pattern: "boom",
  regex: false,
  caseSensitive: false,
  color: "#ff0000",
  notify: true,
};

let pane = 0;
const open = () =>
  getOrCreateSession({
    paneId: `hl${++pane}`,
    tabId: "t",
    hostId: "h",
    hostName: "web-1",
  });

afterEach(() => {
  setSettings({ highlightEnabled: false });
  m.attached.length = 0;
  vi.useRealTimers();
});

describe("keyword highlighting in sessions", () => {
  it("attaches nothing while switched off", () => {
    open();
    expect(m.attached).toEqual([]);
  });

  it("switching on attaches to open terminals, and new ones attach as they open", () => {
    const first = open();
    setSettings({ highlightEnabled: true, highlightRules: [rule] });
    const mine = m.attached.find((h) => h.xterm === first.xterm);
    expect(mine?.rules).toEqual([rule]);
    const second = open();
    expect(m.attached.at(-1)?.xterm).toBe(second.xterm);
    expect(m.attached.at(-1)?.rules).toEqual([rule]);
  });

  it("switching off removes the colors", () => {
    const s = open();
    setSettings({ highlightEnabled: true });
    const h = m.attached.find((a) => a.xterm === s.xterm);
    setSettings({ highlightEnabled: false });
    expect(s.highlighter).toBeNull();
    expect(h?.dispose).toHaveBeenCalled();
  });

  it("recolors open terminals once rule edits settle", () => {
    vi.useFakeTimers();
    const s = open();
    setSettings({ highlightEnabled: true, highlightRules: [] });
    const h = m.attached.find((a) => a.xterm === s.xterm);
    if (!h) throw new Error("not attached");
    setSettings({ highlightRules: [{ ...rule, pattern: "b" }] });
    setSettings({ highlightRules: [rule] });
    expect(h.refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.refresh).toHaveBeenCalledWith([rule]);
  });

  it("shows a matched line as a notice naming the host, one per pane", () => {
    const s = open();
    setSettings({ highlightEnabled: true });
    m.attached.find((a) => a.xterm === s.xterm)?.onNotify("boom happened");
    expect(m.toast).toHaveBeenCalledWith("web-1", {
      id: `highlight-${s.params.paneId}`,
      description: "boom happened",
    });
  });

  it("stops highlighting as soon as a pane starts closing", () => {
    const s = open();
    setSettings({ highlightEnabled: true });
    const h = m.attached.find((a) => a.xterm === s.xterm);
    void destroySession(s.params.paneId);
    expect(h?.dispose).toHaveBeenCalled();
    expect(s.highlighter).toBeNull();
  });
});
