import type { IDisposable, Terminal } from "@xterm/xterm";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import SuggestMenuView from "@/components/terminal/shell/SuggestMenu";
import type { Suggestion } from "./suggestions";

const ROW = 28;
const VISIBLE = 8;
const MIN_WIDTH = 280;
let lists = 0;

export interface SuggestMenu {
  /** Handles a key while the list is open; true when the key was used. */
  handleKey(e: KeyboardEvent): boolean;
  /** Input that reached the pane without being typed in it (broadcast from another pane). */
  sent(data: string): void;
  dispose(): void;
}

/**
 * A list of commands at the cursor that finish what was typed. While it is open, ↑/↓ move
 * the highlight, Tab types the rest of it and Esc closes it; every other key, Enter included,
 * goes to the shell.
 */
export function attachSuggestMenu(
  xterm: Terminal,
  opts: {
    container: HTMLElement;
    /** What's typed at the prompt, or null when not at its end. */
    input: () => string | null;
    suggest: (prefix: string) => Suggestion[];
    send: (text: string) => void;
    /** Subscribes to sources arriving late (history, snippets); returns the unsubscribe. */
    onSourcesChange?: (cb: () => void) => () => void;
    /** A line was sent (Enter): the command may change what's suggested, such as the folder. */
    onSubmit?: () => void;
  },
): SuggestMenu {
  const { container } = opts;
  const host = document.createElement("div");
  host.dataset.suggestMenu = "";
  host.style.position = "absolute";
  host.style.zIndex = "20";
  host.hidden = true;
  if (!container.style.position) container.style.position = "relative";
  container.appendChild(host);
  const root = createRoot(host);
  const listId = `suggest-menu-${++lists}`;

  let items: Suggestion[] = [];
  let selected = 0;
  let typed = "";
  /** Closed with Esc: stays closed until the next printable key. */
  let dismissed = false;
  let disposed = false;
  let maxHeight: number | undefined;
  /** A key was sent whose echo hasn't been drawn, so the screen's input is behind. */
  let unechoed = false;
  /** A row taken while input was behind; typed once the echo arrives. */
  let deferred: Suggestion | undefined;

  const place = () => {
    const screen = container.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) return;
    const cellW = screen.clientWidth / xterm.cols;
    const cellH = screen.clientHeight / xterm.rows;
    // The screen sits inside xterm's own padded wrapper, so measure from the pane itself.
    const box = container.getBoundingClientRect();
    const rect = screen.getBoundingClientRect();
    const originX = rect.left - box.left;
    const originY = rect.top - box.top;
    const { cursorX, cursorY } = xterm.buffer.active;
    const full = Math.min(items.length, VISIBLE) * ROW + 10;
    const below = container.clientHeight - (originY + (cursorY + 1) * cellH);
    const above = originY + cursorY * cellH;
    // Below the cursor when it fits there; else on the side with more room, shortened to it.
    const down = full <= below || below >= above;
    const height = Math.min(full, Math.max(ROW + 10, down ? below : above));
    maxHeight = height < full ? height : undefined;
    const top = down ? originY + (cursorY + 1) * cellH : above - height;
    const left = originX + cursorX * cellW;
    host.style.top = `${top}px`;
    host.style.left = `${Math.max(0, Math.min(left, container.clientWidth - MIN_WIDTH))}px`;
  };

  /** Points the terminal's input at the list and its highlighted row (for screen readers). */
  const describe = (open: boolean) => {
    const area = xterm.textarea;
    if (!area) return;
    area.setAttribute("aria-expanded", String(open));
    if (open) {
      area.setAttribute("aria-controls", listId);
      area.setAttribute("aria-activedescendant", `${listId}-${selected}`);
    } else {
      area.removeAttribute("aria-controls");
      area.removeAttribute("aria-activedescendant");
    }
  };

  const render = () => {
    if (disposed) return;
    if (!items.length) {
      host.hidden = true;
      flushSync(() => root.render(null));
      describe(false);
      return;
    }
    place();
    host.hidden = false;
    flushSync(() =>
      root.render(
        createElement(SuggestMenuView, {
          id: listId,
          maxHeight,
          items,
          selected,
          typed,
          fontFamily: xterm.options.fontFamily,
          onPick: pick,
          onHover: (i: number) => {
            selected = i;
            render();
          },
        }),
      ),
    );
    describe(true);
  };

  const close = () => {
    // Already closed: output streaming past mustn't redraw anything.
    if (!items.length && host.hidden) return;
    items = [];
    render();
  };

  const focused = () =>
    !!xterm.textarea && document.activeElement === xterm.textarea;

  const update = () => {
    if (disposed) return;
    const buf = xterm.buffer.active;
    const input = opts.input();
    if (
      dismissed ||
      !input ||
      !focused() ||
      buf.type !== "normal" ||
      buf.viewportY !== buf.baseY
    )
      return close();
    const next = opts.suggest(input);
    if (input !== typed) selected = 0;
    typed = input;
    items = next;
    selected = Math.min(selected, Math.max(0, items.length - 1));
    render();
  };

  function pick(index: number) {
    const item = items[index];
    close();
    xterm.focus();
    if (!item) return;
    // Typed from the screen's input, so wait until it shows every key sent.
    if (unechoed) deferred = item;
    else take(item);
  }

  function take(item: Suggestion) {
    // The line may have changed since the list was drawn.
    const input = opts.input();
    if (input === null || !item.text.startsWith(input)) return;
    const text =
      item.text.slice(input.length) + (item.source === "command" ? " " : "");
    // Nothing to type: no echo is coming to wait for.
    if (!text) return;
    // Its echo is pending too: a list drawn meanwhile still shows the old input.
    unechoed = true;
    opts.send(text);
  }

  const onFocusOut = () => close();
  const onFocusIn = () => update();
  container.addEventListener("focusout", onFocusOut);
  container.addEventListener("focusin", onFocusIn);

  const sent = (data: string) => {
    unechoed = true;
    // The line is sent or dropped: a row picked for it mustn't land on the next prompt.
    // Enter sends \r; Ctrl+J sends \n, which shells also take as Enter.
    const submit = data.includes("\r") || data.includes("\n");
    if (submit || data.includes("\x03")) deferred = undefined;
    if (submit) opts.onSubmit?.();
  };

  const subs: IDisposable[] = [
    xterm.onWriteParsed(() => {
      unechoed = false;
      const item = deferred;
      deferred = undefined;
      if (item) take(item);
      update();
    }),
    xterm.onCursorMove(update),
    xterm.onScroll(update),
    xterm.onResize(close),
    xterm.onData((data) => {
      sent(data);
      if (dismissed && data.length === 1 && data >= " " && data !== "\x7f")
        dismissed = false;
    }),
  ];
  const stopSources = opts.onSourcesChange?.(update);

  return {
    sent,
    handleKey(e) {
      if (e.type !== "keydown" || host.hidden || !items.length) return false;
      // An input method uses these keys inside its own candidate list.
      if (e.isComposing || e.keyCode === 229) return false;
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return false;
      if (e.key === "Enter") {
        close();
        return false;
      }
      if (e.key === "ArrowDown")
        selected = Math.min(selected + 1, items.length - 1);
      else if (e.key === "ArrowUp") selected = Math.max(selected - 1, 0);
      else if (e.key === "Tab") pick(selected);
      else if (e.key === "Escape") {
        dismissed = true;
        close();
      } else return false;
      // Without this, Tab would move focus out of the terminal.
      e.preventDefault();
      if (e.key.startsWith("Arrow")) render();
      return true;
    },
    dispose() {
      disposed = true;
      for (const s of subs) s.dispose();
      stopSources?.();
      container.removeEventListener("focusout", onFocusOut);
      container.removeEventListener("focusin", onFocusIn);
      describe(false);
      root.unmount();
      host.remove();
    },
  };
}
