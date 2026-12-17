// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ flushes: 0 }));
vi.mock("react-dom", async (real) => {
  const dom = await real<typeof import("react-dom")>();
  return {
    ...dom,
    flushSync: <R>(fn: () => R) => {
      m.flushes++;
      return dom.flushSync(fn);
    },
  };
});

import type { Suggestion } from "./suggestions";
import { attachSuggestMenu, type SuggestMenu } from "./suggestMenu";

const write = (t: Terminal, data: string) =>
  new Promise<void>((r) => t.write(data, r));

const ITEMS: Suggestion[] = [
  { text: "git status", source: "history" },
  { text: "git pull --rebase", source: "snippet", detail: "pull" },
  { text: "git", source: "command", detail: "version control" },
];

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.innerHTML = "";
});

function setup(items: Suggestion[] = ITEMS) {
  const container = document.body.appendChild(document.createElement("div"));
  const t = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.open(container);
  t.focus();
  const state = { input: null as string | null, items };
  const send = vi.fn();
  const onSubmit = vi.fn();
  const menu: SuggestMenu = attachSuggestMenu(t, {
    onSubmit,
    container,
    input: () => state.input,
    suggest: (p) =>
      state.items.filter(
        (s) => s.text.startsWith(p) && s.text.length > p.length,
      ),
    send,
  });
  cleanup = () => {
    menu.dispose();
    t.dispose();
  };
  /** The shell echoes what was typed, which redraws the list. */
  const type = async (text: string) => {
    state.input = (state.input ?? "") + text;
    t.input(text, true);
    await write(t, text);
  };
  const options = () =>
    [...container.querySelectorAll('[role="option"]')] as HTMLElement[];
  const selected = () =>
    options().findIndex((o) => o.getAttribute("aria-selected") === "true");
  const listbox = () =>
    container.querySelector('[role="listbox"]') as HTMLElement | null;
  return {
    t,
    container,
    state,
    send,
    onSubmit,
    menu,
    type,
    options,
    selected,
    listbox,
  };
}

const key = (k: string, mods: Partial<KeyboardEventInit> = {}) =>
  new KeyboardEvent("keydown", { key: k, cancelable: true, ...mods });

describe("suggestion list", () => {
  it("opens with the first row selected once something is typed", async () => {
    const { t, type, options, selected, listbox } = setup();
    await write(t, "$ ");
    expect(listbox()).toBeNull();
    await type("gi");
    expect(options().map((o) => o.textContent)).toEqual([
      expect.stringContaining("git status"),
      expect.stringContaining("git pull --rebase"),
      expect.stringContaining("git"),
    ]);
    expect(options()[1].textContent).toContain("pull");
    expect(selected()).toBe(0);
  });

  it("shows a path by its name and types the rest of it", async () => {
    const { t, type, options, send, menu } = setup([
      {
        text: "cd Music/",
        source: "folder",
        label: "Music/",
        bold: 1,
        detail: "directory",
      },
    ]);
    await write(t, "$ ");
    await type("cd M");
    expect(options()[0].textContent).toBe("Music/directory");
    expect(options()[0].querySelector(".font-semibold")?.textContent).toBe("M");
    expect(options()[0].querySelector('[aria-label="Folder"]')).not.toBeNull();
    menu.handleKey(key("Tab"));
    expect(send).toHaveBeenCalledWith("usic/");
  });

  it("tells a screen reader which row is highlighted", async () => {
    const { t, type, options, listbox, menu } = setup();
    await write(t, "$ ");
    await type("gi");
    const area = t.textarea as HTMLTextAreaElement;
    expect(area.getAttribute("aria-controls")).toBe(listbox()?.id);
    expect(area.getAttribute("aria-expanded")).toBe("true");
    expect(area.getAttribute("aria-activedescendant")).toBe(options()[0].id);
    menu.handleKey(key("ArrowDown"));
    expect(area.getAttribute("aria-activedescendant")).toBe(options()[1].id);
    menu.handleKey(key("Escape"));
    expect(area.getAttribute("aria-activedescendant")).toBeNull();
    expect(area.getAttribute("aria-expanded")).toBe("false");
  });

  it("waits for a typed key's echo before taking a row", async () => {
    const { t, state, type, send, menu } = setup();
    await write(t, "$ ");
    await type("gi");
    // `t` is sent, but its echo hasn't come back: the screen still shows `gi`.
    t.input("t", true);
    expect(menu.handleKey(key("Tab"))).toBe(true);
    expect(send).not.toHaveBeenCalled();
    state.input = "git";
    await write(t, "t");
    expect(send).toHaveBeenCalledWith(" status");
  });

  it("waits for a taken row's echo before taking another", async () => {
    const { t, container, type, send, menu } = setup();
    await write(t, "$ ");
    await type("gi");
    menu.handleKey(key("Tab"));
    expect(send).toHaveBeenCalledTimes(1);
    // The list is drawn again before `t status` echoes: the screen still shows `gi`.
    container.dispatchEvent(new FocusEvent("focusin"));
    menu.handleKey(key("Tab"));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a row the line already holds, and doesn't wait on it", async () => {
    const { t, state, container, type, send, menu } = setup();
    await write(t, "$ ");
    await type("gi");
    // The rest arrived (say, from the shell's own completion) after the list was drawn.
    state.input = "git status";
    menu.handleKey(key("Tab"));
    expect(send).not.toHaveBeenCalled();
    state.input = "gi";
    container.dispatchEvent(new FocusEvent("focusin"));
    menu.handleKey(key("Tab"));
    expect(send).toHaveBeenCalledWith("t status");
  });

  it("shortens the list to the side of the cursor with more room", async () => {
    const { t, container, type, listbox } = setup();
    const screen = container.querySelector(".xterm-screen") as HTMLElement;
    const size = (el: HTMLElement, w: number, h: number) => {
      Object.defineProperty(el, "clientWidth", {
        value: w,
        configurable: true,
      });
      Object.defineProperty(el, "clientHeight", {
        value: h,
        configurable: true,
      });
    };
    // 10 rows of 10px; the cursor on row 4 leaves 50px below and 40px above, and the
    // three rows need 94px.
    size(container, 400, 100);
    size(screen, 400, 100);
    await write(t, `${"\r\n".repeat(4)}$ `);
    await type("gi");
    const host = listbox()?.parentElement as HTMLElement;
    expect(listbox()?.style.maxHeight).toBe("50px");
    expect(host.style.top).toBe("50px");
  });

  it("drops a row picked before its echo once the line is sent", async () => {
    const { t, state, type, send, menu } = setup();
    await write(t, "$ ");
    await type("gi");
    t.input("t", true);
    expect(menu.handleKey(key("Tab"))).toBe(true);
    t.input("\r", true);
    state.input = "";
    await write(t, "t\r\n$ ");
    expect(send).not.toHaveBeenCalled();
  });

  it("says when another pane sends it a line", () => {
    const { menu, onSubmit } = setup();
    menu.sent("cd src");
    expect(onSubmit).not.toHaveBeenCalled();
    menu.sent("\r");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("counts Ctrl+J as sending the line", () => {
    const { menu, onSubmit } = setup();
    menu.sent("cd src\n");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("says when a line is sent", async () => {
    const { t, onSubmit } = setup();
    t.input("ls", true);
    expect(onSubmit).not.toHaveBeenCalled();
    t.input("\r", true);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("stays closed with nothing to offer", async () => {
    const { t, type, listbox } = setup();
    await write(t, "$ ");
    await type("zz");
    expect(listbox()).toBeNull();
  });

  it("moves the highlight with ↑ and ↓ without wrapping", async () => {
    const { t, type, menu, selected } = setup();
    await write(t, "$ ");
    await type("gi");
    expect(menu.handleKey(key("ArrowUp"))).toBe(true);
    expect(selected()).toBe(0);
    for (let i = 0; i < 5; i++) menu.handleKey(key("ArrowDown"));
    expect(selected()).toBe(2);
  });

  it("types the rest of the highlighted item on Tab", async () => {
    const { t, type, menu, send, listbox } = setup();
    await write(t, "$ ");
    await type("gi");
    menu.handleKey(key("ArrowDown"));
    const tab = key("Tab");
    expect(menu.handleKey(tab)).toBe(true);
    expect(tab.defaultPrevented).toBe(true);
    expect(send).toHaveBeenCalledWith("t pull --rebase");
    expect(listbox()).toBeNull();
  });

  it("adds a space after a built-in command", async () => {
    const { t, type, menu, send } = setup([
      { text: "git", source: "command", detail: "version control" },
    ]);
    await write(t, "$ ");
    await type("g");
    menu.handleKey(key("Tab"));
    expect(send).toHaveBeenCalledWith("it ");
  });

  it("closes on Esc until the next printable key", async () => {
    const { t, type, menu, listbox } = setup();
    await write(t, "$ ");
    await type("g");
    expect(menu.handleKey(key("Escape"))).toBe(true);
    expect(listbox()).toBeNull();
    await write(t, "");
    expect(listbox()).toBeNull();
    await type("i");
    expect(listbox()).not.toBeNull();
  });

  it("leaves Enter to the shell and closes", async () => {
    const { t, type, menu, send, listbox } = setup();
    await write(t, "$ ");
    await type("gi");
    expect(menu.handleKey(key("Enter"))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(listbox()).toBeNull();
  });

  it("takes no keys while closed", async () => {
    const { t, menu } = setup();
    await write(t, "$ ");
    for (const k of ["Tab", "ArrowUp", "ArrowDown", "Escape"])
      expect(menu.handleKey(key(k))).toBe(false);
  });

  it("leaves modified keys and input methods alone", async () => {
    const { t, type, menu } = setup();
    await write(t, "$ ");
    await type("gi");
    expect(menu.handleKey(key("Tab", { ctrlKey: true }))).toBe(false);
    expect(menu.handleKey(key("Tab", { shiftKey: true }))).toBe(false);
    expect(menu.handleKey(key("ArrowDown", { isComposing: true }))).toBe(false);
  });

  it("types an item that is clicked", async () => {
    const { t, type, options, send } = setup();
    await write(t, "$ ");
    await type("gi");
    options()[0].click();
    expect(send).toHaveBeenCalledWith("t status");
  });

  it("hides when the terminal loses focus", async () => {
    const { t, type, listbox } = setup();
    await write(t, "$ ");
    await type("gi");
    t.blur();
    expect(listbox()).toBeNull();
  });

  it("doesn't redraw while output streams with the list closed", async () => {
    const { t } = setup();
    await write(t, "$ ");
    m.flushes = 0;
    for (let i = 0; i < 50; i++) await write(t, `line ${i}\r\n`);
    expect(m.flushes).toBe(0);
  });

  it("is removed from the page on dispose", async () => {
    const { t, type, menu, container } = setup();
    await write(t, "$ ");
    await type("gi");
    menu.dispose();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(container.querySelector("[data-suggest-menu]")).toBeNull();
  });
});
