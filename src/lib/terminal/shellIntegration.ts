import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { TERMINAL_REPLY } from "./terminalReply";

// A shell may mark its prompt with OSC 133 (FinalTerm's marks): A prompt start, B input start,
// C command runs, D;<code> command done. Without marks, input starts where the cursor is at
// the first key after Enter, and the command is read off the screen when Enter is pressed.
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

/** A full path just before the prompt sign (`u@h:~/src$`, `[u@h ~]$`, `h:/etc#`), or null. */
const PROMPT_DIR = /(?:^|[:\s[])(~(?:\/[^\s\]]*)?|\/[^\s\]]*)\]?\s*[$#%>]\s*$/;

/** The folder a prompt shows, when it shows the whole path rather than only its name. */
export function promptDir(prompt: string): string | null {
  return PROMPT_DIR.exec(prompt)?.[1] ?? null;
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
    let row = cursor;
    while (row > 0 && buf.getLine(row)?.isWrapped) row--;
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
    if (awaiting) {
      // The echo of this key hasn't arrived yet, so the cursor is still where input starts.
      clearInput();
      const marker = xterm.registerMarker(0);
      const x = xterm.buffer.active.cursorX;
      if (marker) inputStart = { marker, x, prompt: rowText(marker.line, x) };
      awaiting = false;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Ctrl+C and Ctrl+D
    const end = data.search(/[\r\x03\x04]/);
    if (end < 0) return;
    awaiting = true;
    // Only a lone Enter ends one command; a paste with line breaks inside is several.
    const command =
      data[end] === "\r" && end === data.length - 1 ? readCommand() : undefined;
    // One character is an answer to a question (y/n), not a command.
    if (command && command.length > 1 && inputStart) {
      opts.onCommand(command);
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
      if (size.cols !== cols) clearInput();
      cols = size.cols;
    }),
  ];
  if (opts.readTyped) subs.push(xterm.onData(onTyped));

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
    },
  };
}
