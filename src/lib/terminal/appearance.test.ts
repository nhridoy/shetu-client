// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminalThemeFor } from "@/stores/themeStore";
import {
  BELL_FLASH_CLASS,
  fontStack,
  loadFonts,
  ringBell,
  xtermOptions,
} from "./appearance";

const settings = {
  fontFamily: "Fira Code",
  fontSize: 16,
  cursorStyle: "bar" as const,
  cursorBlink: false,
  scrollback: 5000,
};

describe("fontStack", () => {
  it("puts the Nerd Font symbols after the chosen family", () => {
    expect(fontStack("Fira Code")).toBe(
      '"Fira Code", "Symbols Nerd Font Mono", monospace',
    );
  });

  it("uses the system monospace font for Monospace", () => {
    expect(fontStack("Monospace")).toBe('monospace, "Symbols Nerd Font Mono"');
  });
});

describe("xtermOptions", () => {
  it("carries every appearance setting and the theme", () => {
    const theme = terminalThemeFor("nord");
    expect(xtermOptions(settings, theme)).toEqual({
      fontFamily: '"Fira Code", "Symbols Nerd Font Mono", monospace',
      fontSize: 16,
      cursorStyle: "bar",
      cursorBlink: false,
      scrollback: 5000,
      theme,
    });
  });
});

describe("ringBell", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("flashes the pane briefly for a visual bell", () => {
    vi.useFakeTimers();
    const pane = document.createElement("div");
    ringBell("visual", pane);
    expect(pane.classList.contains(BELL_FLASH_CLASS)).toBe(true);
    vi.advanceTimersByTime(200);
    expect(pane.classList.contains(BELL_FLASH_CLASS)).toBe(false);
  });

  it("plays a short tone for a sound bell", () => {
    const start = vi.fn();
    const stop = vi.fn();
    const oscillator = {
      connect: vi.fn(() => ({ connect: vi.fn() })),
      frequency: { value: 0 },
      start,
      stop,
    };
    const gain = { connect: vi.fn(), gain: { value: 1 } };
    vi.stubGlobal(
      "AudioContext",
      vi.fn(function (this: Record<string, unknown>) {
        this.currentTime = 0;
        this.destination = {};
        this.createOscillator = () => oscillator;
        this.createGain = () => gain;
      }),
    );
    const pane = document.createElement("div");
    ringBell("sound", pane);
    expect(start).toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
    expect(pane.classList.contains(BELL_FLASH_CLASS)).toBe(false);
  });

  it("does nothing when the bell is off", () => {
    const pane = document.createElement("div");
    ringBell("none", pane);
    expect(pane.className).toBe("");
  });
});

describe("loadFonts", () => {
  afterEach(() => vi.useRealTimers());

  it("asks for regular and bold of each bundled family and the symbols", async () => {
    const load = vi.fn((_spec: string, _text?: string) => Promise.resolve([]));
    Object.defineProperty(document, "fonts", {
      value: { load },
      configurable: true,
    });
    await loadFonts(["Fira Code", "Monospace"]);
    expect(load.mock.calls.map((c) => c[0])).toEqual([
      '14px "Fira Code"',
      'bold 14px "Fira Code"',
      '14px "Symbols Nerd Font Mono"',
    ]);
  });

  it("gives up waiting after two seconds", async () => {
    vi.useFakeTimers();
    const load = vi.fn(() => new Promise(() => {}));
    Object.defineProperty(document, "fonts", {
      value: { load },
      configurable: true,
    });
    const done = vi.fn();
    void loadFonts(["Fira Code"]).then(done);
    await vi.advanceTimersByTimeAsync(2000);
    expect(done).toHaveBeenCalled();
  });
});
