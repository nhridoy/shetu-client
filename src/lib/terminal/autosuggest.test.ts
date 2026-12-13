// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { attachAutosuggest } from "./autosuggest";

const write = (t: Terminal, data: string) =>
  new Promise<void>((r) => t.write(data, r));

function setup(
  opts: { input?: string | null; history?: string[]; cols?: number } = {},
) {
  const t = new Terminal({
    cols: opts.cols ?? 40,
    rows: 5,
    allowProposedApi: true,
  });
  const state = { input: opts.input ?? null };
  const history = opts.history ?? ["git status"];
  const send = vi.fn();
  const decorate = vi.spyOn(t, "registerDecoration");
  const s = attachAutosuggest(t, {
    input: () => state.input,
    suggest: (p) =>
      history.findLast((c) => c.startsWith(p) && c.length > p.length) ?? null,
    send,
  });
  return { t, state, send, decorate, s };
}

const key = (k: string, mods: Partial<KeyboardEvent> = {}) =>
  new KeyboardEvent("keydown", { key: k, ...mods });

describe("autosuggest", () => {
  it("shows the rest of the newest matching command after the cursor", async () => {
    const { t, state, decorate, s } = setup();
    state.input = "git st";
    await write(t, "$ git st");
    expect(s.suggestion()).toBe("atus");
    expect(decorate).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 8, width: 4 }),
    );
  });

  it("shows nothing without input or a match", async () => {
    const { t, state, decorate, s } = setup();
    await write(t, "$ git st");
    expect(s.suggestion()).toBeNull();
    state.input = "ls";
    await write(t, "");
    expect(s.suggestion()).toBeNull();
    state.input = "";
    await write(t, "");
    expect(s.suggestion()).toBeNull();
    expect(decorate).not.toHaveBeenCalled();
  });

  it("hides the suggestion once the input stops matching", async () => {
    const { t, state, s } = setup();
    state.input = "git st";
    await write(t, "$ git st");
    const shown = s.suggestion();
    state.input = "git sx";
    await write(t, "\bx");
    expect(shown).toBe("atus");
    expect(s.suggestion()).toBeNull();
  });

  it("types the rest on → and takes the key from the shell", async () => {
    const { t, state, send, s } = setup();
    state.input = "git st";
    await write(t, "$ git st");
    expect(s.handleKey(key("ArrowRight"))).toBe(true);
    expect(send).toHaveBeenCalledWith("atus");
    expect(s.suggestion()).toBeNull();
  });

  it("leaves → and other keys to the shell when nothing is suggested", async () => {
    const { t, state, send, s } = setup();
    await write(t, "$ ");
    expect(s.handleKey(key("ArrowRight"))).toBe(false);
    state.input = "git st";
    await write(t, "git st");
    expect(s.handleKey(key("ArrowRight", { shiftKey: true }))).toBe(false);
    expect(s.handleKey(key("ArrowRight", { ctrlKey: true }))).toBe(false);
    expect(s.handleKey(key("Tab"))).toBe(false);
    expect(s.handleKey(new KeyboardEvent("keyup", { key: "ArrowRight" }))).toBe(
      false,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves → to an input method that is composing", async () => {
    const { t, state, send, s } = setup();
    state.input = "git st";
    await write(t, "$ git st");
    expect(s.handleKey(key("ArrowRight", { isComposing: true }))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(s.suggestion()).toBe("atus");
  });

  it("checks the input again before typing, in case the shell moved on", async () => {
    const { t, state, send, s } = setup();
    state.input = "git st";
    await write(t, "$ git st");
    state.input = null;
    expect(s.handleKey(key("ArrowRight"))).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("fits the suggestion in the columns left", async () => {
    const { t, state, decorate } = setup({ cols: 10 });
    state.input = "git st";
    await write(t, "$ git st");
    expect(decorate).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 8, width: 2 }),
    );
  });

  it("redraws the suggestion wider when the pane grows", async () => {
    const { t, state, decorate } = setup({ cols: 10 });
    state.input = "git st";
    await write(t, "$ git st");
    t.resize(40, 5);
    expect(decorate).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 8, width: 4 }),
    );
  });

  it("redraws when told the history changed", async () => {
    const { t, state, s } = setup({ history: [] });
    let changed = () => {};
    const s2 = attachAutosuggest(t, {
      input: () => state.input,
      suggest: () => "git status",
      send: () => {},
      onHistoryChange: (cb) => {
        changed = cb;
        return () => {};
      },
    });
    state.input = "git st";
    expect(s2.suggestion()).toBeNull();
    changed();
    expect(s2.suggestion()).toBe("atus");
    s.dispose();
  });

  it("removes the suggestion on dispose", async () => {
    const { t, state, s } = setup();
    state.input = "git st";
    await write(t, "$ git st");
    s.dispose();
    expect(s.suggestion()).toBeNull();
    await write(t, "a");
    expect(s.suggestion()).toBeNull();
  });
});
