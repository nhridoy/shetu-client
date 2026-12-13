import type { IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";

export interface Autosuggest {
  /** The part of the suggestion not yet typed, or null. */
  suggestion(): string | null;
  /** Types the suggestion on a plain →; true when the key was used for that. */
  handleKey(e: KeyboardEvent): boolean;
  dispose(): void;
}

/**
 * Shows the rest of a suggested command dimmed after the cursor, fish style.
 * `input` is the text typed at the prompt (null when not at a prompt's end).
 */
export function attachAutosuggest(
  xterm: Terminal,
  opts: {
    input: () => string | null;
    suggest: (prefix: string) => string | null;
    send: (text: string) => void;
    /** Subscribes to history changes (it loads late); returns the unsubscribe. */
    onHistoryChange?: (cb: () => void) => () => void;
  },
): Autosuggest {
  let shown:
    | {
        rest: string;
        x: number;
        width: number;
        marker: IMarker;
        decoration?: IDecoration;
      }
    | undefined;
  let disposed = false;

  const hide = () => {
    shown?.decoration?.dispose();
    shown?.marker.dispose();
    shown = undefined;
  };

  const current = (): string | null => {
    const input = opts.input();
    if (!input) return null;
    const suggestion = opts.suggest(input);
    return suggestion?.startsWith(input)
      ? suggestion.slice(input.length) || null
      : null;
  };

  const update = () => {
    if (disposed) return;
    const rest = current();
    const buf = xterm.buffer.active;
    const row = buf.baseY + buf.cursorY;
    const x = buf.cursorX;
    // shortcut: assumes one cell per character, so wide characters may be cut early.
    const width = rest ? Math.min(rest.length, xterm.cols - x) : 0;
    if (
      shown &&
      shown.rest === rest &&
      shown.marker.line === row &&
      shown.x === x &&
      shown.width === width
    )
      return;
    hide();
    if (!rest) return;
    if (width <= 0) return;
    const marker = xterm.registerMarker(0);
    if (!marker) return;
    const decoration = xterm.registerDecoration({
      marker,
      x,
      width,
      layer: "top",
    });
    decoration?.onRender((el) => {
      el.textContent = rest.slice(0, width);
      el.style.opacity = "0.5";
      el.style.whiteSpace = "pre";
      el.style.pointerEvents = "none";
      el.style.color = xterm.options.theme?.foreground ?? "inherit";
      el.style.fontFamily = xterm.options.fontFamily ?? "inherit";
      el.style.fontSize = `${xterm.options.fontSize ?? 14}px`;
      el.style.lineHeight = el.style.height;
    });
    shown = { rest, x, width, marker, decoration };
  };

  const subs: IDisposable[] = [
    xterm.onWriteParsed(update),
    xterm.onCursorMove(update),
    xterm.onResize(update),
  ];
  const stopHistory = opts.onHistoryChange?.(update);

  return {
    suggestion: () => shown?.rest ?? null,
    handleKey(e) {
      if (e.type !== "keydown" || e.key !== "ArrowRight") return false;
      // An input method uses → inside its own candidate text.
      if (e.isComposing || e.keyCode === 229) return false;
      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || !shown)
        return false;
      // The prompt may have changed since it was drawn.
      const rest = current();
      hide();
      if (!rest) return false;
      opts.send(rest);
      return true;
    },
    dispose() {
      disposed = true;
      for (const s of subs) s.dispose();
      stopHistory?.();
      hide();
    },
  };
}
