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
// Bounds how long one expression can run on one row; rows are as wide as the terminal.
// shortcut: text past column 500 isn't matched, raise it if wider terminals are common.
const MAX_LINE_CHARS = 500;
/** A rule whose expression runs this long on one row is dropped until rules change. */
const SLOW_MS = 50;
// shortcut: a burst or rescan looks at the newest 5000 lines only, raise it if older scrollback must be colored.
const MAX_SCAN_LINES = 5000;
// Every marker is shifted on each scrollback trim, so thousands of them stall heavy output.
// shortcut: only the newest 1000 matching lines keep their colors, raise it if trims get cheaper.
export const MAX_COLORED_LINES = 1000;
const SETTLE_MS = 150;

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
  slow?: boolean;
}

function compile(rule: HighlightRule): RegExp {
  const source = rule.regex
    ? rule.pattern
    : rule.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(source, rule.caseSensitive ? "g" : "gi");
}

/** Length of a repeating quantifier (`*`, `+`, `{n,}`, `{n,m}` with m > 1) at `i`, or 0. */
function repeatAt(source: string, i: number): number {
  const c = source[i];
  if (c === "*" || c === "+") return 1;
  const brace = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i));
  if (!brace) return 0;
  const max = brace[2] ? brace[3] : brace[1];
  return max === "" || Number(max) > 1 ? brace[0].length : 0;
}

/**
 * True when a repeated group holds a repetition or alternatives, e.g. `(a+)+` or `(a|aa)*`.
 * Those backtrack exponentially on some inputs, and the input is whatever a host prints.
 */
export function backtracksBadly(source: string): boolean {
  const groups = [{ repeats: false, alternates: false }];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const top = groups[groups.length - 1];
    if (c === "\\") i++;
    else if (c === "[") {
      for (i++; i < source.length && source[i] !== "]"; i++)
        if (source[i] === "\\") i++;
    } else if (c === "(") groups.push({ repeats: false, alternates: false });
    else if (c === "|") top.alternates = true;
    else if (c === ")" && groups.length > 1) {
      const group = groups.pop() as (typeof groups)[number];
      const repeated = repeatAt(source, i + 1) > 0;
      if (repeated && (group.repeats || group.alternates)) return true;
      const parent = groups[groups.length - 1];
      if (repeated || group.repeats) parent.repeats = true;
      if (group.alternates) parent.alternates = true;
    } else if (repeatAt(source, i)) top.repeats = true;
  }
  return false;
}

/** Count of repeats that can run long: `*`, `+`, `{n,}`, or `{n,m}` with m of 10 or more. */
function longRepeats(source: string): number {
  let count = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") i++;
    else if (c === "[") {
      for (i++; i < source.length && source[i] !== "]"; i++)
        if (source[i] === "\\") i++;
    } else if (c === "*" || c === "+") count++;
    else if (c === "{") {
      const brace = /^\{\d+,(\d*)\}/.exec(source.slice(i));
      if (brace && (brace[1] === "" || Number(brace[1]) >= 10)) count++;
    }
  }
  return count;
}

/** Why a rule's expression can't be used, or null when it can (or is still empty). */
export function ruleError(rule: HighlightRule): string | null {
  if (!rule.pattern) return null;
  try {
    compile(rule);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  if (!rule.regex) return null;
  if (backtracksBadly(rule.pattern))
    return "it repeats a group that itself repeats or has alternatives, which can take forever on some output";
  // Each long repeat multiplies the work on a row that almost matches.
  if (longRepeats(rule.pattern) > 2)
    return "it has more than two repeats that can run long (*, + or a count of 10 or more), which can take seconds on some output";
  return null;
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
  // Notify rules first, so other rules filling the cap can't hide a notice.
  const ordered = [
    ...compiled.filter((c) => c.rule.notify),
    ...compiled.filter((c) => !c.rule.notify),
  ];
  for (const c of ordered) {
    if (c.slow) continue;
    const { rule, re } = c;
    const started = performance.now();
    re.lastIndex = 0;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (m[0] === "") {
        re.lastIndex++;
        continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length, rule });
      if (out.length >= MAX_MATCHES_PER_LINE) break;
    }
    // One run can't be stopped, but a rule this slow won't get another.
    if (performance.now() - started > SLOW_MS) c.slow = true;
    if (out.length >= MAX_MATCHES_PER_LINE) break;
  }
  return out;
}

/**
 * A buffer row's printed text and, per character, the cells it covers: `cells[i]` is the
 * column it starts at and `ends[i]` the column after its cell (wide characters take two
 * cells; combining marks share their base's cell). Never-written cells at the end are left out.
 */
export function lineText(
  line: IBufferLine,
  cols: number,
): { text: string; cells: number[]; ends: number[] } {
  let text = "";
  const cells: number[] = [];
  const ends: number[] = [];
  let printed = 0;
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) continue;
    const chars = cell.getChars();
    const shown = chars || " ";
    for (let i = 0; i < shown.length; i++) {
      cells.push(x);
      ends.push(x + width);
    }
    text += shown;
    if (chars) printed = text.length;
  }
  return {
    text: text.slice(0, printed),
    cells: cells.slice(0, printed),
    ends: ends.slice(0, printed),
  };
}

interface Entry {
  marker: IMarker;
  decorations: IDecoration[];
  text: string;
  notify: boolean;
  notified: boolean;
}

export interface Highlighter {
  /** Drops every color and rescans the buffer with these rules. */
  refresh(rules: HighlightRule[]): void;
  dispose(): void;
}

/**
 * Colors rule matches in a terminal's output with decorations (the text itself is untouched).
 * Rows still on screen can be rewritten, so they're rescanned after every write. A finished
 * line notifies once, and again only if it's rewritten: on a rescan, rows above the lowest
 * cursor row so far count as already noticed, so rescans (rule edits, resizes, screen switches) never repeat or invent notices.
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
  /** First row that was still on screen at the last scan; unset means rescan. */
  let scanFrom: IMarker | undefined;
  /** The lowest cursor row seen so far: rows above it were finished and have been noticed. */
  // Unset (attached on the alternate screen) means every finished row counts as noticed.
  let seen: IMarker | undefined =
    xterm.buffer.active.type === "normal" ? xterm.registerMarker(0) : undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const drop = (entry: Entry) => {
    for (const d of entry.decorations) d.dispose();
    entry.marker.dispose();
    entries.delete(entry);
    live.delete(entry);
  };

  const dropAll = () => {
    for (const e of [...entries]) drop(e);
    scanFrom?.dispose();
    scanFrom = undefined;
  };

  // Only moves down, so a cursor moving back up doesn't turn finished lines into new ones.
  const markSeen = (cursor: number) => {
    if (seen && seen.line >= cursor) return;
    seen?.dispose();
    seen = xterm.registerMarker(0);
  };

  const scan = () => {
    const buf = xterm.buffer.active;
    if (disposed || settleTimer || buf.type !== "normal") return;
    const cursor = buf.baseY + buf.cursorY;
    if (!compiled.length) return markSeen(cursor);
    const end = buf.length;
    // Between rescans a new entry means the row's text changed, so it's new output. A rescan
    // rebuilds every entry, so it goes by `seen` (a trimmed-away marker reads -1).
    const noticedBelow = scanFrom
      ? Number.NEGATIVE_INFINITY
      : seen
        ? seen.line
        : Number.POSITIVE_INFINITY;
    let from: number;
    if (!scanFrom) from = Math.max(0, end - MAX_SCAN_LINES);
    else from = scanFrom.isDisposed ? 0 : scanFrom.line;
    const byLine = new Map<number, Entry>();
    for (const e of live) byLine.set(e.marker.line, e);

    for (let y = from; y < end; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const { text, cells, ends } = lineText(line, xterm.cols);
      let entry = byLine.get(y);
      if (entry && entry.text !== text) {
        drop(entry);
        entry = undefined;
      }
      if (!entry) {
        const matches = findMatches(text, compiled);
        const marker = matches.length
          ? xterm.registerMarker(y - cursor)
          : undefined;
        if (marker) {
          const made: Entry = {
            marker,
            decorations: [],
            text,
            notify: matches.some((m) => m.rule.notify),
            notified: y < noticedBelow,
          };
          for (const m of matches) {
            const deco = xterm.registerDecoration({
              marker,
              x: cells[m.start],
              width: ends[m.end - 1] - cells[m.start],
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
    markSeen(cursor);
  };

  const rescan = () => {
    dropAll();
    scan();
  };

  const refresh = () => {
    compiled = compileRules(rules);
    rescan();
  };

  // Resizes and screen switches come in bursts (a window drag, a program flipping screens),
  // and each would rescan thousands of rows: wait for them to stop, then rescan once.
  const settle = () => {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      rescan();
    }, SETTLE_MS);
  };

  const subs: IDisposable[] = [
    xterm.onWriteParsed(scan),
    // Reflow moves text between rows, so colors drawn by column are stale.
    xterm.onResize(settle),
    // Decorations are found by row on whichever screen shows, so hide them at once for the
    // alternate screen (vim, less) and redraw them when the normal one is back.
    xterm.buffer.onBufferChange((buf) => {
      dropAll();
      if (buf.type === "normal") settle();
    }),
  ];
  refresh();

  return {
    refresh(next) {
      rules = next;
      refresh();
    },
    dispose() {
      for (const s of subs) s.dispose();
      clearTimeout(settleTimer);
      dropAll();
      seen?.dispose();
      disposed = true;
    },
  };
}
