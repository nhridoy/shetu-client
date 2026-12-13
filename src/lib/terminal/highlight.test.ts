// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import {
  attachHighlighter,
  compileRules,
  DEFAULT_HIGHLIGHT_RULES,
  findMatches,
  type HighlightRule,
  isHighlightRule,
  lineText,
  ruleError,
} from "./highlight";

const rule = (over: Partial<HighlightRule> = {}): HighlightRule => ({
  id: "r1",
  pattern: "error",
  regex: false,
  caseSensitive: false,
  color: "#ff0000",
  notify: false,
  ...over,
});

const words = (text: string, rules: HighlightRule[]) =>
  findMatches(text, compileRules(rules)).map((m) => text.slice(m.start, m.end));

describe("matching", () => {
  it("finds a plain word anywhere, ignoring case, with regex characters taken literally", () => {
    expect(words("Error: errors.", [rule()])).toEqual(["Error", "error"]);
    expect(words("a.b axb", [rule({ pattern: "a.b" })])).toEqual(["a.b"]);
  });

  it("matches case when asked", () => {
    expect(words("Error error", [rule({ caseSensitive: true })])).toEqual([
      "error",
    ]);
  });

  it("uses a regular expression when asked", () => {
    expect(
      words("code 404 and 500", [rule({ pattern: "\\d{3}", regex: true })]),
    ).toEqual(["404", "500"]);
  });

  it.each([
    "(a+)+$",
    "(\\w+)*$",
    "(a|aa)+",
    "((ab)*)+",
    "(?:x+){2,}",
    "(a*){3}",
    "(?:(?:a|aa))+$",
  ])("refuses %s, which can take forever on some output", (pattern) => {
    const risky = rule({ pattern, regex: true });
    expect(ruleError(risky)).toMatch(/take forever/);
    expect(compileRules([risky])).toEqual([]);
  });

  it.each(["a*a*a*b", ".*a.*b.*c", "a{1,50}a{1,50}a{1,50}b"])(
    "refuses %s, whose long repeats take seconds on some output",
    (pattern) => {
      const risky = rule({ pattern, regex: true });
      expect(ruleError(risky)).toMatch(/run long/);
      expect(compileRules([risky])).toEqual([]);
    },
  );

  it("stops using a rule that took too long on one line", () => {
    const compiled = compileRules([
      rule({ pattern: "slow" }),
      rule({ id: "b", pattern: "ok" }),
    ]);
    const now = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(100)
      .mockReturnValue(100);
    try {
      const text = "slow ok";
      const found = () =>
        findMatches(text, compiled).map((m) => text.slice(m.start, m.end));
      expect(found()).toEqual(["slow", "ok"]);
      expect(found()).toEqual(["ok"]);
    } finally {
      now.mockRestore();
    }
  });

  it("stops using a slow rule even when it filled the per-line cap", () => {
    const compiled = compileRules([rule({ pattern: "a" })]);
    const now = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValue(100);
    try {
      expect(findMatches("a ".repeat(60), compiled)).toHaveLength(50);
      expect(findMatches("a ".repeat(60), compiled)).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    "\\d+\\.\\d+",
    ".*error.*",
    "\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}",
    "fail(ed|ure)?",
    "[(a+)]+",
    "\\(a+\\)+",
    "(ab){2}",
    "x{2,3}",
  ])("accepts %s", (pattern) => {
    expect(ruleError(rule({ pattern, regex: true }))).toBeNull();
  });

  it("skips an invalid expression and names its problem", () => {
    const bad = rule({ pattern: "(unclosed", regex: true });
    expect(compileRules([bad])).toEqual([]);
    expect(ruleError(bad)).toBeTruthy();
    expect(ruleError(rule())).toBeNull();
  });

  it("skips empty patterns and matches that are empty", () => {
    expect(compileRules([rule({ pattern: "" })])).toEqual([]);
    expect(words("abc", [rule({ pattern: "x*", regex: true })])).toEqual([]);
  });

  it("caps matches on one line at 50", () => {
    expect(words("a ".repeat(80), [rule({ pattern: "a" })])).toHaveLength(50);
  });

  it("default rules color whole words only", () => {
    expect(
      words(
        "ERROR failed failure fatal denied terrorism Warning warn",
        DEFAULT_HIGHLIGHT_RULES,
      ),
    ).toEqual([
      "ERROR",
      "failed",
      "failure",
      "fatal",
      "denied",
      "Warning",
      "warn",
    ]);
    expect(DEFAULT_HIGHLIGHT_RULES.every(isHighlightRule)).toBe(true);
  });
});

describe("isHighlightRule", () => {
  it("rejects bad colors, long patterns and wrong types", () => {
    expect(isHighlightRule(rule())).toBe(true);
    expect(isHighlightRule(rule({ color: "red" }))).toBe(false);
    expect(isHighlightRule(rule({ pattern: "x".repeat(201) }))).toBe(false);
    expect(isHighlightRule({ ...rule(), notify: "yes" })).toBe(false);
    expect(isHighlightRule(rule({ id: "bad id!" }))).toBe(false);
    expect(isHighlightRule(null)).toBe(false);
  });
});

function term(cols = 40, rows = 5) {
  return new Terminal({ cols, rows, allowProposedApi: true, scrollback: 100 });
}

const write = (t: Terminal, data: string) =>
  new Promise<void>((r) => t.write(data, r));

const settle = () => new Promise((r) => setTimeout(r, 200));

describe("lineText", () => {
  it("maps characters to cell columns across wide characters", async () => {
    const t = term();
    await write(t, "世界 error");
    const line = t.buffer.active.getLine(0);
    if (!line) throw new Error("no line");
    const { text, cells, ends } = lineText(line, t.cols);
    expect(text).toBe("世界 error");
    const at = text.indexOf("error");
    expect(cells[at]).toBe(5);
    expect(ends[at + 4]).toBe(10);
    expect(ends[0]).toBe(2);
  });

  it("keeps printed trailing spaces and leaves out blank cells", async () => {
    const t = term();
    await write(t, "error  ");
    const line = t.buffer.active.getLine(0);
    if (!line) throw new Error("no line");
    expect(lineText(line, t.cols).text).toBe("error  ");
  });
});

function spyDecorations(t: Terminal) {
  const made: {
    line: number;
    x: number;
    width?: number;
    color?: string;
    deco: { isDisposed: boolean };
  }[] = [];
  const real = t.registerDecoration.bind(t);
  vi.spyOn(t, "registerDecoration").mockImplementation((opts) => {
    const deco = real(opts);
    if (deco)
      made.push({
        line: opts.marker.line,
        x: opts.x ?? 0,
        width: opts.width,
        color: opts.foregroundColor,
        deco,
      });
    return deco;
  });
  const live = () =>
    made
      .filter((d) => !d.deco.isDisposed)
      .map(({ line, x, width, color }) => ({ line, x, width, color }));
  return live;
}

describe("attachHighlighter", () => {
  it("colors matches at their cells as output arrives", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "ok\r\n世界 error here\r\n");
    expect(live()).toEqual([{ line: 1, x: 5, width: 5, color: "#ff0000" }]);
  });

  it("rescans the line being written so a word split across writes is found once", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "an err");
    await write(t, "or");
    await write(t, " and more");
    expect(live()).toEqual([{ line: 0, x: 3, width: 5, color: "#ff0000" }]);
  });

  it("drops a line's colors when it is rewritten without the word", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "error");
    await write(t, "\r\x1b[2Kfine");
    expect(live()).toEqual([]);
  });

  it("colors lines that scrolled past in one burst", async () => {
    const t = term(40, 3);
    const live = spyDecorations(t);
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "error 0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n");
    expect(live().map((d) => d.line)).toEqual([0]);
  });

  it("notifies once per completed line with a notify rule", async () => {
    const t = term();
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    await write(t, "build error");
    expect(onNotify).not.toHaveBeenCalled();
    await write(t, " here\r\n");
    await write(t, "next\r\n");
    expect(onNotify).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith("build error here");
  });

  it("refresh recolors all output with new rules without notifying", async () => {
    const t = term();
    const live = spyDecorations(t);
    const onNotify = vi.fn();
    const h = attachHighlighter(t, { rules: [rule()], onNotify });
    await write(t, "error\r\nwarn\r\n");
    h.refresh([
      rule({ id: "w", pattern: "warn", color: "#00ff00", notify: true }),
    ]);
    expect(live()).toEqual([{ line: 1, x: 0, width: 4, color: "#00ff00" }]);
    await write(t, "more\r\n");
    expect(onNotify).not.toHaveBeenCalled();
  });

  it("draws nothing without rules and stops on dispose", async () => {
    const t = term();
    const live = spyDecorations(t);
    const h = attachHighlighter(t, { rules: [], onNotify: () => {} });
    await write(t, "error\r\n");
    expect(live()).toEqual([]);
    h.refresh([rule()]);
    expect(live()).toHaveLength(1);
    h.dispose();
    expect(live()).toEqual([]);
    await write(t, "error\r\n");
    expect(live()).toEqual([]);
  });

  it("leaves the alternate screen alone", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "\x1b[?1049herror in vim");
    expect(live()).toEqual([]);
  });

  it("keeps colors for the newest 1000 matching lines only", async () => {
    const t = new Terminal({
      cols: 20,
      rows: 5,
      allowProposedApi: true,
      scrollback: 3000,
    });
    const live = spyDecorations(t);
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "error\r\n".repeat(1500));
    expect(live().map((d) => d.line)).toEqual(
      Array.from({ length: 1000 }, (_, i) => 500 + i),
    );
  });

  it("hides colors on the alternate screen and redraws them on return without notices", async () => {
    const t = term();
    const live = spyDecorations(t);
    const onNotify = vi.fn();
    const h = attachHighlighter(t, {
      rules: [rule({ notify: true })],
      onNotify,
    });
    await write(t, "old error\r\n");
    expect(onNotify).toHaveBeenCalledTimes(1);
    await write(t, "\x1b[?1049h");
    expect(live()).toEqual([]);
    h.refresh([rule({ notify: true, color: "#00ff00" })]);
    await write(t, "in vim\x1b[?1049l");
    await settle();
    await write(t, "x");
    expect(live()).toEqual([{ line: 0, x: 4, width: 5, color: "#00ff00" }]);
    expect(onNotify).toHaveBeenCalledTimes(1);
  });

  it("colors output already on screen when attached, without notices", async () => {
    const t = term();
    const live = spyDecorations(t);
    await write(t, "old error\r\n");
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    expect(live()).toHaveLength(1);
    await write(t, "x");
    expect(onNotify).not.toHaveBeenCalled();
  });

  it("recolors once after a burst of resizes", async () => {
    vi.useFakeTimers();
    try {
      const t = term();
      attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
      const spy = vi.spyOn(t, "registerDecoration");
      t.write("error\r\n");
      vi.advanceTimersByTime(50);
      spy.mockClear();
      t.resize(30, 5);
      t.resize(35, 5);
      t.resize(40, 5);
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(200);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches an expression anchored at the end of the line", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, {
      rules: [rule({ pattern: "error$", regex: true })],
      onNotify: () => {},
    });
    await write(t, "build error\r\n");
    expect(live()).toHaveLength(1);
  });

  it("matches a printed trailing space", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, {
      rules: [rule({ pattern: "error " })],
      onNotify: () => {},
    });
    await write(t, "error \r\n");
    expect(live()).toEqual([{ line: 0, x: 0, width: 6, color: "#ff0000" }]);
  });

  it("covers a whole cell when the match ends inside a combining sequence", async () => {
    const t = term();
    const live = spyDecorations(t);
    attachHighlighter(t, {
      rules: [rule({ pattern: "e" })],
      onNotify: () => {},
    });
    await write(t, "e\u0301x\r\n");
    expect(live()).toEqual([{ line: 0, x: 0, width: 1, color: "#ff0000" }]);
  });

  it("notifies for a match early in a burst longer than 5000 lines", async () => {
    const t = new Terminal({
      cols: 20,
      rows: 5,
      allowProposedApi: true,
      scrollback: 10000,
    });
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    await write(t, `error\r\n${"ok\r\n".repeat(6000)}`);
    expect(onNotify).toHaveBeenCalledWith("error");
  });

  it("still notifies for the line being written when a refresh lands mid-line", async () => {
    const t = term();
    const onNotify = vi.fn();
    const h = attachHighlighter(t, {
      rules: [rule({ notify: true })],
      onNotify,
    });
    await write(t, "build error");
    h.refresh([rule({ notify: true })]);
    await write(t, "\r\n");
    expect(onNotify).toHaveBeenCalledWith("build error");
  });

  it("still notifies for the line being written across a resize", async () => {
    const t = term();
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    await write(t, "error");
    t.resize(39, 5);
    await settle();
    await write(t, "\r\n");
    expect(onNotify).toHaveBeenCalledTimes(1);
  });

  it("notices lines completed while a resize settles", async () => {
    const t = term();
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    t.resize(39, 5);
    await write(t, "late error\r\n");
    await settle();
    expect(onNotify).toHaveBeenCalledWith("late error");
  });

  it("rescans once after a flood of screen switches", async () => {
    const t = term();
    attachHighlighter(t, { rules: [rule()], onNotify: () => {} });
    await write(t, "error\r\n");
    const spy = vi.spyOn(t, "registerDecoration");
    await write(t, "\x1b[?1049h\x1b[?1049l".repeat(50));
    expect(spy).not.toHaveBeenCalled();
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("checks notify rules even when other rules fill the per-line cap", async () => {
    const t = new Terminal({ cols: 200, rows: 5, allowProposedApi: true });
    const onNotify = vi.fn();
    attachHighlighter(t, {
      rules: [
        rule({ pattern: "a" }),
        rule({ id: "n", pattern: "boom", notify: true }),
      ],
      onNotify,
    });
    await write(t, `${"a ".repeat(60)}boom\r\n`);
    expect(onNotify).toHaveBeenCalledTimes(1);
  });

  it("counts lines finished while no rule applied as noticed", async () => {
    const t = term();
    const onNotify = vi.fn();
    const h = attachHighlighter(t, { rules: [], onNotify });
    await write(t, "error\r\n");
    h.refresh([rule({ notify: true })]);
    await write(t, "next\r\n");
    expect(onNotify).not.toHaveBeenCalled();
  });

  it("doesn't notify again for a finished line the cursor moved back over", async () => {
    const t = term();
    const onNotify = vi.fn();
    const h = attachHighlighter(t, {
      rules: [rule({ notify: true })],
      onNotify,
    });
    await write(t, "error\r\n");
    await write(t, "\x1b[1A");
    h.refresh([rule({ notify: true })]);
    await write(t, "\x1b[1B");
    expect(onNotify).toHaveBeenCalledTimes(1);
  });

  it("notifies for a finished line rewritten above the cursor", async () => {
    const t = term();
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    await write(t, "a\r\nb\r\nc\r\n");
    await write(t, "\x1b[H");
    await write(t, "\x1b[2Kerror\r\n");
    expect(onNotify).toHaveBeenCalledWith("error");
  });

  it("notifies for new output after the screen is cleared", async () => {
    const t = term();
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    await write(t, "a\r\nb\r\nc\r\n");
    await write(t, "\x1b[H\x1b[2Jerror\r\n");
    expect(onNotify).toHaveBeenCalledWith("error");
  });

  it("switched on inside vim, raises no notices for older output on return", async () => {
    const t = term();
    await write(t, "old error\r\n\x1b[?1049hvim");
    const onNotify = vi.fn();
    attachHighlighter(t, { rules: [rule({ notify: true })], onNotify });
    await write(t, "\x1b[?1049l");
    await settle();
    await write(t, "x\r\n");
    expect(onNotify).not.toHaveBeenCalled();
  });
});
