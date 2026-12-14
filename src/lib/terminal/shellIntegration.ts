import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { TERMINAL_REPLY } from "./terminalReply";

// A shell may mark its prompt with OSC 133 (FinalTerm's marks): A prompt start, B input start,
// C command runs, D;<code> command done. Without marks, input starts where the cursor is at
// the first key after Enter, and the command is read off the screen once the next prompt shows
// (by then its echo has arrived, and a `> ` prompt says it continues on more lines).
const MAX_PROMPTS = 500;
const MAX_COMMAND = 1000;
/** Rows a single command may wrap over before it's taken for something else. */
const MAX_COMMAND_ROWS = 20;
const NOT_FOUND = "127";
/**
 * Shell prompts carry one of these (bash `$ #`, zsh `%`, fish and PowerShell `>`, themes'
 * arrows); questions such as `Password:` or `Key [None]:` and pager prompts don't.
 */
const PROMPT_SIGN = /[$#%>❯➜λ»]/;

/** A shell's prompt for the next line of a command that isn't finished (bash/zsh PS2). */
const CONTINUATION = /^\s*>\s*$/;

/**
 * Prompts that show the whole folder: `user@host:/srv/My Project$`, `host:/etc#`, and
 * `[user@host ~]$` (that one shows a name only, unless it's `~` or `/…`).
 */
const PROMPT_DIRS = [
  /(?:^|\s)(?:[\w.-]+@)?[\w.-]+:((?:~|\/).*?)\s*[$#%>]\s*$/,
  /\[[\w.-]+@[\w.-]+\s+((?:~|\/)[^\]]*)\]\s*[$#%>]\s*$/,
];

/** The folder a prompt shows, when it shows the whole path rather than only its name. */
export function promptDir(prompt: string): string | null {
  for (const re of PROMPT_DIRS) {
    const dir = re.exec(prompt)?.[1];
    if (dir) return dir;
  }
  return null;
}

export interface ShellIntegration {
  /** Text typed at the prompt so far, or null when not at the end of a prompt's input. */
  input(): string | null;
  /** The shell's folder: as it last reported it (OSC 7), else as its prompt shows it. */
  cwd(): string | null;
  /** Scrolls to the previous (-1) or next (1) prompt; false when there are none. */
  jump(direction: -1 | 1): boolean;
  dispose(): void;
}

interface InputStart {
  marker: IMarker;
  x: number;
  /** Without marks: the row's text left of the input when typing began. */
  prompt?: string;
  /** Without marks: text right of the input when typing began (a right-side prompt). */
  right?: string;
}

/** A typed command after Enter, read again once the next prompt shows. */
interface Submitted {
  marker: IMarker;
  x: number;
  right: string;
  /** As read when Enter was pressed. */
  text: string;
}

export function attachShellIntegration(
  xterm: Terminal,
  opts: {
    onCommand: (command: string) => void;
    /** Whether to read commands from typed keys when the shell doesn't mark its prompts. */
    readTyped?: () => boolean;
  },
): ShellIntegration {
  const prompts: IMarker[] = [];
  let inputStart: InputStart | undefined;
  let pending: string | undefined;
  let submitted: Submitted | undefined;
  /** The shell marks its prompts, so typed keys aren't needed to find them. */
  let marked = false;
  /** The next key starts a new input. */
  let awaiting = true;
  /** The folder the shell last reported with OSC 7. */
  let reported: string | null = null;

  const clearInput = () => {
    inputStart?.marker.dispose();
    inputStart = undefined;
  };

  const addPrompt = (marker: IMarker) => {
    prompts.push(marker);
    if (prompts.length > MAX_PROMPTS) prompts.shift()?.dispose();
  };

  const commit = (code?: string) => {
    if (pending !== undefined && code !== NOT_FOUND) opts.onCommand(pending);
    pending = undefined;
  };

  const rowText = (y: number, end: number) =>
    xterm.buffer.active.getLine(y)?.translateToString(false, 0, end) ?? "";

  /**
   * The row where input starts. Without marks, the same prompt must still be left of the
   * input on the cursor's line; when the shell reprinted it (a completion list, Ctrl+L) the
   * start follows it. Anything else (a question, a search, a pager) isn't a shell prompt.
   */
  const startRow = (): number | undefined => {
    if (!inputStart) return;
    if (inputStart.prompt === undefined)
      return inputStart.marker.line >= 0 ? inputStart.marker.line : undefined;
    const buf = xterm.buffer.active;
    const cursor = buf.baseY + buf.cursorY;
    let top = cursor;
    while (top > 0 && buf.getLine(top)?.isWrapped) top--;
    // A long prompt wraps too, so input can start on any row of the line: the first whose
    // text left of the input is the prompt.
    let row = top;
    while (row < cursor && rowText(row, inputStart.x) !== inputStart.prompt)
      row++;
    const prompt = rowText(row, inputStart.x);
    if (prompt !== inputStart.prompt || !PROMPT_SIGN.test(prompt)) return;
    if (row !== inputStart.marker.line) {
      const marker = xterm.registerMarker(row - cursor);
      if (!marker) return;
      inputStart.marker.dispose();
      inputStart.marker = marker;
    }
    return row;
  };

  /** Without marks the cursor is on the input; text right at it isn't part of what's typed. */
  const textAtCursor = () => {
    const buf = xterm.buffer.active;
    return !!buf
      .getLine(buf.baseY + buf.cursorY)
      ?.getCell(buf.cursorX)
      ?.getChars();
  };

  /** The command between the input start and the cursor, or undefined if it isn't one line. */
  const readCommand = (): string | undefined => {
    const first = startRow();
    if (!inputStart || first === undefined) return;
    const typed = inputStart.prompt !== undefined;
    if (typed && textAtCursor()) return;
    const buf = xterm.buffer.active;
    const cursor = buf.baseY + buf.cursorY;
    let text = "";
    for (let y = first; y <= cursor; y++) {
      // Too long to read whole: a cut-down command would be suggested later.
      if (y >= first + MAX_COMMAND_ROWS) return;
      const line = buf.getLine(y);
      if (!line) break;
      if (y > first && !line.isWrapped) {
        // A real line break: whatever follows (the cursor's empty row aside) is another line.
        if (line.translateToString(true).trim() || y < cursor) return;
        break;
      }
      // Typed: only up to the cursor, so a right-side prompt stays out.
      const end = typed && y === cursor ? buf.cursorX : xterm.cols;
      // Cell by cell: a wide character that wrapped leaves an empty cell that isn't a space.
      for (let x = y === first ? inputStart.x : 0; x < end; x++) {
        const cell = line.getCell(x);
        if (cell?.getWidth()) text += cell.getChars();
      }
    }
    return clean(text);
  };

  /** Reads `marker`'s logical line from `x` to the end of its last wrapped row. */
  const readLine = (marker: IMarker, x: number): string | undefined => {
    const buf = xterm.buffer.active;
    const first = marker.line;
    if (first < 0) return;
    let text = "";
    for (let y = first; ; y++) {
      if (y >= first + MAX_COMMAND_ROWS) return;
      const line = buf.getLine(y);
      if (!line) break;
      const next = buf.getLine(y + 1);
      // A wide character that didn't fit leaves the row's last cell unused, not a space.
      const end =
        next?.isWrapped && next.getCell(0)?.getWidth() === 2
          ? xterm.cols - 1
          : xterm.cols;
      for (let col = y === first ? x : 0; col < xterm.cols; col++) {
        const cell = line.getCell(col);
        // An empty cell is a gap (a space); a wide character's second cell has no width.
        if (cell?.getWidth()) text += cell.getChars() || (col < end ? " " : "");
      }
      if (!next?.isWrapped) break;
    }
    return text.replace(/ +$/, "");
  };

  /**
   * Saves a typed command once the next prompt shows (or, `force`, at the next key): by then
   * the echo of keys typed ahead of Enter has arrived. A `> ` prompt means the command goes
   * on over more lines, which isn't saved.
   */
  const settle = (force = false) => {
    if (!submitted) return;
    const buf = xterm.buffer.active;
    if (buf.type !== "normal") return;
    const cursor = buf.baseY + buf.cursorY;
    const prompt = rowText(cursor, buf.cursorX);
    const moved = cursor > submitted.marker.line;
    if (!force && !(moved && PROMPT_SIGN.test(prompt))) return;
    const s = submitted;
    submitted = undefined;
    if (moved && CONTINUATION.test(prompt)) return;
    let line = readLine(s.marker, s.x);
    if (line !== undefined && s.right && line.endsWith(s.right))
      line = line.slice(0, -s.right.length).replace(/ +$/, "");
    // The echo of keys typed ahead of Enter continues the text; a gap of spaces before more
    // text is a right-side prompt drawn later.
    const rest = line?.startsWith(s.text) ? line.slice(s.text.length) : "";
    const command = rest && !rest.startsWith("  ") ? clean(line ?? "") : s.text;
    if (command && command.length > 1) opts.onCommand(command);
  };

  const clean = (text: string): string | undefined => {
    // Only plain spaces are padding; other trailing whitespace (a no-break space) is typed.
    const command = text.replace(/ +$/, "");
    if (
      !command.trim() ||
      command.startsWith(" ") ||
      // An escaped space at the end can't be told from padding, so it'd be lost.
      command.endsWith("\\") ||
      command.length > MAX_COMMAND
    )
      return;
    return command;
  };

  /** The typed line has text (Ctrl+D then edits it rather than ending input). */
  const lineHasText = () => {
    const row = startRow();
    if (!inputStart || row === undefined) return false;
    const line = xterm.buffer.active.getLine(row);
    return !!line?.translateToString(true, inputStart.x).trim();
  };

  const onMark = (data: string): boolean => {
    if (xterm.buffer.active.type !== "normal") return true;
    const kind = data.split(";")[0];
    if (kind === "A") {
      commit();
      clearInput();
      const marker = xterm.registerMarker(0);
      if (marker) addPrompt(marker);
    } else if (kind === "B") {
      marked = true;
      commit();
      clearInput();
      const marker = xterm.registerMarker(0);
      if (marker) inputStart = { marker, x: xterm.buffer.active.cursorX };
    } else if (kind === "C") {
      pending = readCommand();
      clearInput();
    } else if (kind === "D") commit(data.split(";")[1]);
    return true;
  };

  const onTyped = (data: string) => {
    if (marked || !opts.readTyped?.()) return;
    if (xterm.buffer.active.type !== "normal" || TERMINAL_REPLY.test(data))
      return;
    settle(true);
    if (awaiting) {
      // The echo of this key hasn't arrived yet, so the cursor is still where input starts.
      clearInput();
      const marker = xterm.registerMarker(0);
      const x = xterm.buffer.active.cursorX;
      const line = marker && xterm.buffer.active.getLine(marker.line);
      if (marker)
        inputStart = {
          marker,
          x,
          prompt: rowText(marker.line, x),
          right: line?.translateToString(true, x).trim() ?? "",
        };
      awaiting = false;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Ctrl+C and Ctrl+D
    const end = data.search(/[\r\x03\x04]/);
    if (end < 0) return;
    // Ctrl+D on a line with text deletes a character; only on an empty line does it end input.
    if (data[end] === "\x04" && lineHasText()) return;
    awaiting = true;
    // Only a lone Enter ends one command; a paste with line breaks inside is several.
    const command =
      data[end] === "\r" && end === data.length - 1 ? readCommand() : undefined;
    // One character is an answer to a question (y/n), not a command.
    if (
      command &&
      command.length > 1 &&
      inputStart &&
      !CONTINUATION.test(inputStart.prompt ?? "")
    ) {
      submitted = {
        marker: inputStart.marker,
        x: inputStart.x,
        right: inputStart.right ?? "",
        text: command,
      };
      addPrompt(inputStart.marker);
      inputStart = undefined;
    } else clearInput();
  };

  let cols = xterm.cols;
  const subs: IDisposable[] = [
    xterm.parser.registerOscHandler(133, onMark),
    xterm.parser.registerOscHandler(7, (data) => {
      const path = /^file:\/\/[^/]*(\/.*)$/.exec(data)?.[1];
      try {
        if (path) reported = decodeURIComponent(path);
      } catch {}
      return true;
    }),
    // A width change reflows rows, so the saved input column no longer points at the input.
    xterm.onResize((size) => {
      if (size.cols !== cols) {
        clearInput();
        // Rows reflowed: keep the command as it was read at Enter.
        if (submitted) {
          const { text } = submitted;
          submitted = undefined;
          opts.onCommand(text);
        }
      }
      cols = size.cols;
    }),
  ];
  if (opts.readTyped)
    subs.push(
      xterm.onData(onTyped),
      xterm.onWriteParsed(() => settle()),
    );

  return {
    input() {
      const buf = xterm.buffer.active;
      if (!inputStart || buf.type !== "normal") return null;
      const row = startRow();
      if (row === undefined || row !== buf.baseY + buf.cursorY) return null;
      if (buf.cursorX < inputStart.x || textAtCursor()) return null;
      return (
        buf.getLine(row)?.translateToString(false, inputStart.x, buf.cursorX) ??
        null
      );
    },
    cwd() {
      if (reported) return reported;
      const row = startRow();
      if (!inputStart || row === undefined) return null;
      return promptDir(rowText(row, inputStart.x));
    },
    jump(direction) {
      const live = prompts.filter((m) => m.line >= 0);
      if (!live.length) return false;
      const top = xterm.buffer.active.viewportY;
      const target =
        direction < 0
          ? live.filter((m) => m.line < top).at(-1)
          : live.find((m) => m.line > top);
      if (target) xterm.scrollToLine(target.line);
      return true;
    },
    dispose() {
      for (const s of subs) s.dispose();
      for (const m of prompts) m.dispose();
      prompts.length = 0;
      clearInput();
      pending = undefined;
      submitted = undefined;
    },
  };
}
