import type {
  IBufferLine,
  IDecoration,
  IDisposable,
  IMarker,
  Terminal,
} from "@xterm/xterm";

/** A word or expression drawn in its color wherever it shows up in terminal output. */
export interface HighlightRule {
  id: string;
  pattern: string;
  /** Pattern is a regular expression; otherwise it's taken literally. */
  regex: boolean;
  caseSensitive: boolean;
  /** #rrggbb: the only form xterm decorations take. */
  color: string;
  /** Show a notice when a finished line matches. */
  notify: boolean;
}

export const MAX_HIGHLIGHT_RULES = 50;
export const MAX_PATTERN = 200;
const MAX_MATCHES_PER_LINE = 50;
const MAX_LINE_CHARS = 2000;
// shortcut: a burst or rescan looks at the newest 5000 lines only, raise it if older scrollback must be colored.
const MAX_SCAN_LINES = 5000;
// Every marker is shifted on each scrollback trim, so thousands of them stall heavy output.
// shortcut: only the newest 1000 matching lines keep their colors, raise it if trims get cheaper.
export const MAX_COLORED_LINES = 1000;
const RESIZE_SETTLE_MS = 150;

export const DEFAULT_HIGHLIGHT_RULES: HighlightRule[] = [
  {
    id: "default-error",
    pattern: "\\b(error|fail(ed|ure)?|fatal|denied)\\b",
    regex: true,
    caseSensitive: false,
    color: "#ef4444",
    notify: false,
  },
  {
    id: "default-warn",
    pattern: "\\bwarn(ing)?\\b",
    regex: true,
    caseSensitive: false,
    color: "#eab308",
    notify: false,
  },
];

export function isHighlightRule(v: unknown): v is HighlightRule {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    /^[\w-]{1,64}$/.test(r.id) &&
    typeof r.pattern === "string" &&
    r.pattern.length <= MAX_PATTERN &&
    typeof r.regex === "boolean" &&
    typeof r.caseSensitive === "boolean" &&
    typeof r.color === "string" &&
    /^#[0-9a-f]{6}$/i.test(r.color) &&
    typeof r.notify === "boolean"
  );
}

export interface CompiledRule {
  rule: HighlightRule;
  re: RegExp;
}

function compile(rule: HighlightRule): RegExp {
  const source = rule.regex
    ? rule.pattern
    : rule.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(source, rule.caseSensitive ? "g" : "gi");
}

/** Why a rule's expression can't be used, or null when it can (or is still empty). */
export function ruleError(rule: HighlightRule): string | null {
  if (!rule.pattern) return null;
  try {
    compile(rule);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Rules ready to match; empty and invalid ones are left out. */
export function compileRules(rules: HighlightRule[]): CompiledRule[] {
  const out: CompiledRule[] = [];
  for (const rule of rules) {
    if (!rule.pattern || ruleError(rule)) continue;
    out.push({ rule, re: compile(rule) });
  }
  return out;
}

export interface Match {
  start: number;
  end: number;
  rule: HighlightRule;
}

export function findMatches(text: string, compiled: CompiledRule[]): Match[] {
  const line = text.slice(0, MAX_LINE_CHARS);
  const out: Match[] = [];
  for (const { rule, re } of compiled) {
    re.lastIndex = 0;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (m[0] === "") {
        re.lastIndex++;
        continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length, rule });
      if (out.length >= MAX_MATCHES_PER_LINE) return out;
    }
  }
  return out;
}

/**
 * A buffer row's text and, for each character, the cell column it starts at.
 * Wide characters take two cells; `cells[text.length]` is the column after the last one.
 */
export function lineText(
  line: IBufferLine,
  cols: number,
): { text: string; cells: number[] } {
  let text = "";
  const cells: number[] = [];
  let next = 0;
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) continue;
    const chars = cell.getChars() || " ";
    for (let i = 0; i < chars.length; i++) cells.push(x);
    text += chars;
    next = x + width;
  }
  cells.push(next);
  return { text, cells };
}

interface Entry {
  marker: IMarker;
  decorations: IDecoration[];
  text: string;
  notify: boolean;
  notified: boolean;
}

export interface Highlighter {
  /** Drops every color and rescans the whole buffer with these rules, without notifying. */
  refresh(rules: HighlightRule[]): void;
  dispose(): void;
}

/**
 * Colors rule matches in a terminal's output with decorations (the text itself is untouched).
 * Rows still on screen can be rewritten, so they're rescanned after every write.
 */
export function attachHighlighter(
  xterm: Terminal,
  opts: { rules: HighlightRule[]; onNotify: (line: string) => void },
): Highlighter {
  let rules = opts.rules;
  let compiled = compileRules(rules);
  const entries = new Set<Entry>();
  /** Entries on rows that can still change (on screen at the last scan). */
  const live = new Set<Entry>();
  /** First row that was still on screen at the last scan. */
  let scanFrom: IMarker | undefined;
  /** A rescan is owed that must not notify (set by refresh, kept across the alternate screen). */
  let quiet = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const drop = (entry: Entry) => {
    for (const d of entry.decorations) d.dispose();
    entry.marker.dispose();
    entries.delete(entry);
    live.delete(entry);
  };

  const scan = (silent: boolean) => {
    const buf = xterm.buffer.active;
    if (disposed || !compiled.length || buf.type !== "normal") return;
    const silentNow = silent || quiet;
    quiet = false;
    const cursor = buf.baseY + buf.cursorY;
    const end = buf.length;
    let from = scanFrom && !scanFrom.isDisposed ? scanFrom.line : 0;
    from = Math.max(from, end - MAX_SCAN_LINES);
    const byLine = new Map<number, Entry>();
    for (const e of live) byLine.set(e.marker.line, e);

    for (let y = from; y < end; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const { text, cells } = lineText(line, xterm.cols);
      let entry = byLine.get(y);
      if (entry && entry.text !== text) {
        drop(entry);
        entry = undefined;
      }
      if (!entry) {
        // Trailing blank cells aren't output; without trimming, `error$` never matches.
        const matches = findMatches(text.trimEnd(), compiled);
        const marker = matches.length
          ? xterm.registerMarker(y - cursor)
          : undefined;
        if (marker) {
          const made: Entry = {
            marker,
            decorations: [],
            text,
            notify: matches.some((m) => m.rule.notify),
            notified: silentNow,
          };
          for (const m of matches) {
            const deco = xterm.registerDecoration({
              marker,
              x: cells[m.start],
              width: cells[m.end] - cells[m.start],
              foregroundColor: m.rule.color,
              layer: "top",
            });
            if (deco) made.decorations.push(deco);
          }
          marker.onDispose(() => {
            entries.delete(made);
            live.delete(made);
          });
          entries.add(made);
          live.add(made);
          entry = made;
          // Sets keep insertion order, so the first entry is the oldest.
          if (entries.size > MAX_COLORED_LINES)
            drop(entries.values().next().value as Entry);
        }
      }
      if (entry?.notify && !entry.notified && y < cursor) {
        entry.notified = true;
        opts.onNotify(text.trim());
      }
    }

    for (const e of live) if (e.marker.line < buf.baseY) live.delete(e);
    scanFrom?.dispose();
    scanFrom = xterm.registerMarker(buf.baseY - cursor);
  };

  const refresh = () => {
    compiled = compileRules(rules);
    for (const e of [...entries]) drop(e);
    scanFrom?.dispose();
    scanFrom = undefined;
    quiet = true;
    scan(true);
  };

  const subs: IDisposable[] = [
    xterm.onWriteParsed(() => scan(false)),
    // Reflow moves text between rows, so colors drawn by column are stale; a window drag
    // sends many resizes, so recolor once they settle.
    xterm.onResize(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(refresh, RESIZE_SETTLE_MS);
    }),
    // Decorations are found by row on whichever screen shows, so drop them for the
    // alternate screen (vim, less) and redraw them when the normal one is back.
    xterm.buffer.onBufferChange(refresh),
  ];
  refresh();

  return {
    refresh(next) {
      rules = next;
      refresh();
    },
    dispose() {
      for (const s of subs) s.dispose();
      clearTimeout(resizeTimer);
      for (const e of [...entries]) drop(e);
      scanFrom?.dispose();
      disposed = true;
    },
  };
}
