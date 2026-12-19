// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  let releaseFonts = () => {};
  const fonts = new Promise<void>((resolve) => {
    releaseFonts = resolve;
  });
  Object.defineProperty(document, "fonts", {
    value: { load: () => fonts },
    configurable: true,
  });
  return {
    fit: vi.fn(),
    bells: [] as (() => void)[],
    releaseFonts,
    addons: [] as unknown[],
  };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(() => Promise.reject(new Error("no store in tests"))),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    modes = { bracketedPasteMode: false };
    buffer = { active: { baseY: 0, viewportY: 0 } };
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
    }
    loadAddon(addon: unknown) {
      m.addons.push(addon);
    }
    attachCustomKeyEventHandler() {}
    open() {}
    onData() {}
    onResize() {}
    onBell(listener: () => void) {
      m.bells.push(listener);
    }
    writeln() {}
    scrollToBottom() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = m.fit;
  },
}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/addon-image", () => ({
  ImageAddon: class {
    constructor(readonly options: Record<string, unknown>) {}
  },
}));
vi.mock("./shellIntegration");
vi.mock("./suggestMenu");

import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { terminalThemeFor, useThemeStore } from "@/stores/themeStore";
import { BELL_FLASH_CLASS } from "./appearance";
import {
  attachSession,
  getOrCreateSession,
  terminalFontsReady,
} from "./sessionManager";

function setSettings(
  patch: Partial<ReturnType<typeof useSettingsStore.getState>["settings"]>,
) {
  const { settings } = useSettingsStore.getState();
  useSettingsStore.setState({ settings: { ...settings, ...patch } });
}

async function fontsLoaded() {
  m.releaseFonts();
  await terminalFontsReady;
}

describe("terminal appearance", () => {
  it("starts on the system font until the bundled fonts load, then switches", async () => {
    setSettings({ fontFamily: "Fira Code" });
    const session = getOrCreateSession({
      paneId: "p0",
      tabId: "t",
      hostId: "h",
      hostName: "x",
    });
    expect(session.xterm.options.fontFamily).toBe("monospace");
    m.releaseFonts();
    await terminalFontsReady;
    expect(session.xterm.options.fontFamily).toBe(
      '"Fira Code", "Symbols Nerd Font Mono", monospace',
    );
  });

  it("creates terminals from the settings and keeps open ones in step", async () => {
    await fontsLoaded();
    setSettings({
      fontFamily: "Iosevka",
      fontSize: 18,
      cursorStyle: "underline",
      cursorBlink: false,
      scrollback: 3000,
    });
    const session = getOrCreateSession({
      paneId: "p1",
      tabId: "t",
      hostId: "h",
      hostName: "x",
    });
    expect(session.xterm.options).toMatchObject({
      fontFamily: '"Iosevka", "Symbols Nerd Font Mono", monospace',
      fontSize: 18,
      cursorStyle: "underline",
      cursorBlink: false,
      scrollback: 3000,
    });

    for (const side of ["clientWidth", "clientHeight"])
      Object.defineProperty(session.container, side, { value: 400 });
    m.fit.mockClear();
    setSettings({ fontSize: 20, cursorStyle: "bar" });
    expect(session.xterm.options).toMatchObject({
      fontSize: 20,
      cursorStyle: "bar",
    });
    expect(m.fit).toHaveBeenCalled();

    useThemeStore.setState({ currentTheme: "nord" });
    expect(session.xterm.options.theme).toEqual(terminalThemeFor("nord"));
  });

  it("uses the chosen terminal color scheme over the app theme", async () => {
    await fontsLoaded();
    useThemeStore.setState({ currentTheme: "nord" });
    const session = getOrCreateSession({
      paneId: "p3",
      tabId: "t",
      hostId: "h",
      hostName: "x",
    });
    setSettings({ terminalScheme: "theme:dracula" });
    expect(session.xterm.options.theme).toEqual(terminalThemeFor("dracula"));
    // The pane around the cell grid takes the scheme's background, not the app theme's.
    expect(session.container.style.background).toBe(
      terminalThemeFor("dracula").background,
    );
    setSettings({ terminalScheme: "" });
    expect(session.xterm.options.theme).toEqual(terminalThemeFor("nord"));
  });

  it("shows Sixel and iTerm images, keeping at most 32 MB of them per pane", async () => {
    const { ImageAddon } = await import("@xterm/addon-image");
    m.addons.length = 0;
    getOrCreateSession({
      paneId: "img",
      tabId: "t",
      hostId: "h",
      hostName: "x",
    });
    const images = m.addons.find((a) => a instanceof ImageAddon) as
      | { options: Record<string, unknown> }
      | undefined;
    expect(images?.options).toMatchObject({
      sixelSupport: true,
      iipSupport: true,
      storageLimit: 32,
    });
    // Storage only evicts older images, so one image must fit in the 32 MB on its own
    // (the add-on counts 4 bytes a pixel and 1 MB as 10^6 bytes).
    const { pixelLimit, storageLimit } = (images?.options ?? {}) as {
      pixelLimit: number;
      storageLimit: number;
    };
    expect((pixelLimit * 4) / 1e6).toBeLessThanOrEqual(storageLimit);
  });

  it("leaves images off where the WebView can't compile WebAssembly", async () => {
    const { ImageAddon } = await import("@xterm/addon-image");
    m.addons.length = 0;
    const compile = vi.spyOn(WebAssembly, "Module").mockImplementation(() => {
      throw new WebAssembly.CompileError("refused by CSP");
    });
    try {
      getOrCreateSession({
        paneId: "no-wasm",
        tabId: "t",
        hostId: "h",
        hostName: "x",
      });
    } finally {
      compile.mockRestore();
    }
    expect(m.addons.some((a) => a instanceof ImageAddon)).toBe(false);
  });

  it("rings the bell the settings ask for", () => {
    setSettings({ bellStyle: "visual" });
    const session = getOrCreateSession({
      paneId: "p2",
      tabId: "t",
      hostId: "h",
      hostName: "x",
    });
    m.bells.at(-1)?.();
    expect(session.container.classList.contains(BELL_FLASH_CLASS)).toBe(true);
  });

  it("tells a starting local shell about a grid change it missed", async () => {
    await fontsLoaded();
    let started = () => {};
    vi.mocked(invoke).mockImplementation((command) =>
      command === "connect_local"
        ? new Promise((resolve) => {
            started = () => resolve(undefined);
          })
        : Promise.resolve(undefined),
    );
    const session = getOrCreateSession({
      paneId: "p9",
      tabId: "t",
      hostId: "local",
      hostName: "Local",
      connectionType: "local",
    });
    attachSession(session, document.createElement("div"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("connect_local", expect.anything()),
    );
    // A font change refits while the shell starts, before it can be told.
    (session.xterm as { cols: number }).cols = 100;
    started();
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("resize_local", {
        sessionId: "p9",
        cols: 100,
        rows: 24,
      }),
    );
  });
});
