import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clipboard = vi.hoisted(() => ({
  readText: vi.fn(),
  writeText: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => clipboard);
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(async () => ({ get: vi.fn(), set: vi.fn(), save: vi.fn() })),
}));

import type { ContextMenuItem } from "@/components/ui/ContextMenu";
import { useShortcutStore } from "@/stores/shortcuts/shortcutStore";
import { terminalContextMenuItems } from "./terminalContextMenu";

function terminal(selection = "") {
  return {
    hasSelection: vi.fn(() => selection !== ""),
    getSelection: vi.fn(() => selection),
    paste: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    focus: vi.fn(),
  };
}

function item(items: ContextMenuItem[], label: string) {
  const found = items.find((i) => "label" in i && i.label === label);
  if (!found || !("label" in found)) throw new Error(`no ${label} item`);
  return found;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  clipboard.readText.mockResolvedValue("ls -la");
  clipboard.writeText.mockResolvedValue(undefined);
  useShortcutStore.setState({ overrides: {} });
});
const realPlatform = navigator.platform;
afterEach(() => {
  Object.defineProperty(navigator, "platform", {
    value: realPlatform,
    configurable: true,
  });
});

describe("terminalContextMenuItems", () => {
  it("disables Copy without a selection", () => {
    const items = terminalContextMenuItems(terminal(), vi.fn(), vi.fn());
    expect(item(items, "Copy").disabled).toBe(true);
  });

  it("copies the selection to the clipboard", async () => {
    const term = terminal("hello");
    item(terminalContextMenuItems(term, vi.fn(), vi.fn()), "Copy").onClick();
    await flush();
    expect(clipboard.writeText).toHaveBeenCalledWith("hello");
    expect(term.focus).toHaveBeenCalled();
  });

  it("pastes clipboard text through the terminal input", async () => {
    const term = terminal();
    item(terminalContextMenuItems(term, vi.fn(), vi.fn()), "Paste").onClick();
    await flush();
    expect(term.paste).toHaveBeenCalledWith("ls -la");
  });

  it("selects all, clears, and splits the pane", () => {
    const term = terminal();
    const split = vi.fn();
    const items = terminalContextMenuItems(term, split, vi.fn());
    item(items, "Select All").onClick();
    item(items, "Clear").onClick();
    item(items, "Split Right").onClick();
    item(items, "Split Down").onClick();
    expect(term.selectAll).toHaveBeenCalled();
    expect(term.clear).toHaveBeenCalled();
    expect(split).toHaveBeenNthCalledWith(1, "horizontal");
    expect(split).toHaveBeenNthCalledWith(2, "vertical");
  });

  it("Find… opens the find bar, right after Select All", () => {
    const openFind = vi.fn();
    const items = terminalContextMenuItems(
      terminal(),
      vi.fn(),
      vi.fn(),
      openFind,
    );
    const labels = items.map((i) => ("label" in i ? i.label : "—"));
    expect(labels.indexOf("Find…")).toBe(labels.indexOf("Select All") + 1);
    expect(
      terminalContextMenuItems(terminal(), vi.fn(), vi.fn()).some(
        (i) => "label" in i && i.label === "Find…",
      ),
    ).toBe(false);
    item(items, "Find…").onClick();
    expect(openFind).toHaveBeenCalled();
  });

  it("Broadcast Input toggles and is checked while on", () => {
    const toggle = vi.fn();
    const entry = (on: boolean) =>
      terminalContextMenuItems(terminal(), vi.fn(), vi.fn(), vi.fn(), {
        on,
        toggle,
      }).flatMap((i) =>
        "label" in i && i.label.includes("Broadcast")
          ? [[i.label, i.checked]]
          : [],
      );
    expect(entry(false)).toEqual([["Broadcast Input", false]]);
    expect(entry(true)).toEqual([["Broadcast Input", true]]);
    item(
      terminalContextMenuItems(terminal(), vi.fn(), vi.fn(), vi.fn(), {
        on: false,
        toggle,
      }),
      "Broadcast Input",
    ).onClick();
    expect(toggle).toHaveBeenCalled();
  });

  it("snippets_opens_the_palette in its own group before Clear", () => {
    const openSnippets = vi.fn();
    const items = terminalContextMenuItems(terminal(), vi.fn(), openSnippets);
    const labels = items.map((i) => ("label" in i ? i.label : "|"));
    expect(labels.slice(2, 6)).toEqual(["Select All", "|", "Snippets…", "|"]);
    expect(labels[6]).toBe("Clear");
    item(items, "Snippets…").onClick();
    expect(openSnippets).toHaveBeenCalled();
  });

  const shortcuts = (platform: string) => {
    Object.defineProperty(navigator, "platform", {
      value: platform,
      configurable: true,
    });
    const items = terminalContextMenuItems(terminal(), vi.fn(), vi.fn());
    return Object.fromEntries(
      items.flatMap((i) => ("label" in i ? [[i.label, i.shortcut]] : [])),
    );
  };

  it("shows_shortcuts_that_work_on_each_platform", () => {
    expect(shortcuts("Linux x86_64")).toMatchObject({
      Copy: "Ctrl+Shift+C",
      Paste: "Ctrl+Shift+V",
      "Select All": undefined,
      "Snippets…": "Ctrl+Shift+P",
      Clear: undefined,
      "Split Right": "Ctrl+\\",
      "Split Down": "Ctrl+Shift+\\",
    });
    expect(shortcuts("MacIntel")).toMatchObject({
      Copy: "⌘C",
      Paste: "⌘V",
      "Snippets…": "⇧⌘P",
      "Split Right": "⌘\\",
      "Split Down": "⇧⌘\\",
    });
  });

  it("labels_follow_a_rebinding", async () => {
    Object.defineProperty(navigator, "platform", {
      value: "Linux x86_64",
      configurable: true,
    });
    await useShortcutStore
      .getState()
      .setBinding("terminal.palette", "ctrl+alt+p");
    expect(shortcuts("Linux x86_64")["Snippets…"]).toBe("Ctrl+Alt+P");
  });

  it("empty_binding_has_no_label", async () => {
    Object.defineProperty(navigator, "platform", {
      value: "Linux x86_64",
      configurable: true,
    });
    await useShortcutStore.getState().setBinding("terminal.splitRight", "");
    expect(shortcuts("Linux x86_64")["Split Right"]).toBeUndefined();
  });
});

describe("Send break", () => {
  it("Send break appears only for serial panes and calls stream_break", () => {
    const labels = (items: ContextMenuItem[]) =>
      items.flatMap((i) => ("label" in i ? [i.label] : []));
    const term = terminal();
    expect(
      labels(terminalContextMenuItems(term, vi.fn(), vi.fn())),
    ).not.toContain("Send break");
    const sendBreak = vi.fn();
    const items = terminalContextMenuItems(
      term,
      vi.fn(),
      vi.fn(),
      undefined,
      undefined,
      sendBreak,
    );
    item(items, "Send break").onClick?.();
    expect(sendBreak).toHaveBeenCalledTimes(1);
  });
});
