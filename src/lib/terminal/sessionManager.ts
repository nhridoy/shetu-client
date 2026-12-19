import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerminal } from "@xterm/xterm";
import { toast } from "sonner";
import { autoStartWithTerminal } from "@/lib/forwarding/autoStart";
import "@xterm/xterm/css/xterm.css";
import { FONT_FAMILIES } from "@/lib/settings/options";
import {
  type HostProtocol,
  hostProtocol,
  useHostStore,
} from "@/stores/hosts/hostStore";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import {
  broadcastTargets,
  useTerminalStore,
} from "@/stores/terminal/terminalStore";
import { useThemeStore } from "@/stores/themeStore";
import { ConnectCancelled, connectSavedTerminal } from "./agentForwarding";
import { loadFonts, ringBell, xtermOptions } from "./appearance";
import { resolveTerminalTheme } from "./colorSchemes";
import { historyKey, onHistoryChange, recordCommand } from "./commandHistory";
import { attachHighlighter, type Highlighter } from "./highlight";
import { createInstalledCommands } from "./installedCommands";
import { createPathSuggestions, type DirEntry } from "./pathSuggestions";
import {
  dropPendingCredentials,
  forgetSession,
  savePendingCredentials,
} from "./pendingCredentials";
import {
  askSerialPort,
  rememberSerialPort,
  type SerialPortView,
  serialPortChoice,
} from "./serialPortAsk";
import {
  beginHistoryAttempt,
  captureHistoryOutput,
  finishHistoryAttempt,
  markHistoryConnected,
} from "./sessionHistory";
import {
  attachShellIntegration,
  type ShellIntegration,
} from "./shellIntegration";
import { onSnippetsChange } from "./snippetSuggestions";
import { suggest } from "./suggestions";
import { attachSuggestMenu, type SuggestMenu } from "./suggestMenu";
import { handleTerminalKey } from "./terminalKeys";
import { TERMINAL_REPLY } from "./terminalReply";

export interface SessionParams {
  paneId: string;
  tabId: string;
  hostId: string;
  hostName: string;
  hostAddress?: string;
  hostPort?: number;
  hostUsername?: string;
  authType?: "inherit" | "password" | "key" | "both" | "none" | "identity";
  keyId?: string;
  connectionType?: "ssh" | "local" | "telnet" | "serial";
  shell?: string;
  /** Restored or reconnecting on its own: never stops to ask (e.g. for a serial port). */
  automatic?: boolean;
}

export interface Session {
  params: SessionParams;
  xterm: XTerminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  /** Writes input to this pane's shell; a no-op until it connects. */
  send: (data: string) => void;
  /** False during a background insert: it must not broadcast to other panes. */
  fanOut: boolean;
  container: HTMLDivElement;
  opened: boolean;
  resizeObserver: ResizeObserver | null;
  resizeRaf: number;
  unlisten: (() => void) | null;
  cancelReconnect: (() => void) | null;
  /** Telnet/Serial: the "Connection lost" Reconnect button (a manual connect). */
  reconnect?: () => Promise<void>;
  historyAttemptId: string | null;
  /** Set as soon as the pane starts closing, so a pending connect gives up. */
  closed: boolean;
  /** Keyword colors; null while highlighting is switched off. */
  highlighter: Highlighter | null;
  shell: ShellIntegration;
  suggestMenu: SuggestMenu | null;
}

const sessions = new Map<string, Session>();

/** Whether the WebView lets us compile WebAssembly (CSP `'wasm-unsafe-eval'`). */
function canCompileWasm(): boolean {
  try {
    new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    return true;
  } catch {
    return false;
  }
}

function createSession(params: SessionParams): Session {
  const container = document.createElement("div");
  container.style.width = "100%";
  container.style.height = "100%";
  container.style.display = "block";

  const appearance = currentAppearance();
  // xterm paints only the cell grid; the strip left over around it shows the container.
  container.style.background = appearance.theme.background;
  const xterm = new XTerminal({
    ...appearance,
    allowTransparency: true,
    convertEol: true,
    // The search add-on highlights matches with decorations, a proposed API.
    allowProposedApi: true,
  });

  const fitAddon = new FitAddon();
  xterm.loadAddon(fitAddon);
  xterm.onBell(() =>
    ringBell(useSettingsStore.getState().settings.bellStyle, container),
  );
  xterm.loadAddon(new WebLinksAddon());
  // Sixel and iTerm inline images (`img2sixel`, `imgcat`), capped per pane: 128 MB by default.
  // Storage only evicts older images, so one image (4 bytes a pixel) must fit in 32 MB alone.
  // Both decoders are WebAssembly; where the WebView refuses it, an iTerm image would throw
  // inside xterm's parser, so the pane goes without images (and keeps xterm's DA answer).
  if (canCompileWasm())
    xterm.loadAddon(
      new ImageAddon({
        sixelSupport: true,
        iipSupport: true,
        storageLimit: 32,
        pixelLimit: 8_000_000,
      }),
    );
  const searchAddon = new SearchAddon();
  xterm.loadAddon(searchAddon);
  // A shown suggestion takes → first; every other key goes the usual way.
  xterm.attachCustomKeyEventHandler((e) =>
    session.suggestMenu?.handleKey(e)
      ? false
      : handleTerminalKey(e, xterm, navigator.platform.includes("Mac")),
  );

  const session: Session = {
    params,
    xterm,
    fitAddon,
    searchAddon,
    send: () => {},
    fanOut: true,
    container,
    opened: false,
    resizeObserver: null,
    resizeRaf: 0,
    unlisten: null,
    cancelReconnect: null,
    historyAttemptId: null,
    closed: false,
    highlighter: null,
    shell: attachShellIntegration(xterm, {
      // Suggestions off means nothing is kept either.
      onCommand: (command) => {
        if (useSettingsStore.getState().settings.autosuggestEnabled)
          recordCommand(historyKey(params), command);
      },
      // Serial and Telnet are mostly device consoles, whose pagers wait for keys mid-output.
      // Asked each time: a saved host's kind is filled in after the session is made.
      readTyped: () =>
        params.connectionType !== "serial" &&
        params.connectionType !== "telnet",
    }),
    suggestMenu: null,
  };
  if (useSettingsStore.getState().settings.highlightEnabled)
    startHighlighting(session);
  if (useSettingsStore.getState().settings.autosuggestEnabled)
    startSuggestMenu(session);

  return session;
}

/** A saved host's kind; the host list may not have read it from the payload yet. */
async function sessionKind(params: SessionParams): Promise<HostProtocol> {
  if (params.connectionType && params.connectionType !== "local")
    return params.connectionType;
  if (!params.hostId || params.hostId.startsWith("direct_")) return "ssh";
  const store = useHostStore.getState();
  const listed = store.hosts.find((h) => h.id === params.hostId)?.protocol;
  if (listed) return listed;
  const host = await store.getDecryptedHost(params.hostId).catch(() => null);
  return host ? hostProtocol(host) : "ssh";
}

/**
 * The port to open: this device's choice, else the host's own (null). A manual connect whose
 * port this computer lacks asks for one and remembers it; an automatic one never asks.
 */
async function serialPath(
  params: SessionParams,
  automatic: boolean,
): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  const chosen = await serialPortChoice(params.hostId);
  if (automatic) return chosen ?? null;
  const store = useHostStore.getState();
  const host =
    store.hosts.find((h) => h.id === params.hostId && h.serial) ??
    (await store.getDecryptedHost(params.hostId).catch(() => null));
  const wanted = chosen ?? host?.serial?.path;
  const ports = await invoke<SerialPortView[]>("serial_ports").catch(
    () => [] as SerialPortView[],
  );
  if (wanted && ports.some((p) => p.path === wanted)) return chosen ?? null;
  const picked = await askSerialPort(params.hostName, ports, wanted);
  if (!picked) throw new Error("No serial port chosen");
  await rememberSerialPort(params.hostId, picked);
  return picked;
}

async function connectViaTauri(session: Session) {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");

  const { params, xterm } = session;
  const cols = xterm.cols;
  const rows = xterm.rows;

  const update = useTerminalStore.getState().updatePaneConnectionStatus;
  const updateReconnect = useTerminalStore.getState().updatePaneReconnectState;
  update(params.tabId, params.paneId, "connecting");
  const kind = await sessionKind(params);
  // destroySession reads it to close the right kind of session.
  params.connectionType = kind;
  const stream = kind !== "ssh";

  let reconnectCleanup: (() => void) | null = null;
  let destroyed = false;

  const clearReconnect = () => {
    reconnectCleanup?.();
    reconnectCleanup = null;
  };

  session.cancelReconnect = () => {
    destroyed = true;
    clearReconnect();
  };

  const doConnect = async (retry = false, manual = false) => {
    const attemptId = await beginHistoryAttempt(
      params.hostId,
      params.hostName,
      kind,
      params.paneId,
    );
    // Pane closed while the start was pending: destroySession saw no attempt to finish.
    if (destroyed || session.closed) {
      await finishHistoryAttempt(attemptId, "ended", "pane closed");
      return;
    }
    session.historyAttemptId = attemptId;
    const savedHost = params.hostId
      ? useHostStore.getState().hosts.find((h) => h.id === params.hostId)
      : undefined;

    try {
      // Any saved host goes through Rust's saved route (its proxy too), even when this vault's
      // host list doesn't hold it; only direct connections open a plain socket.
      if (kind === "serial") {
        const path = await serialPath(
          params,
          !manual && (retry || !!params.automatic),
        );
        // Closed while the port picker was open: nothing would ever close this session.
        if (destroyed || session.closed) {
          await finishHistoryAttempt(attemptId, "ended", "pane closed");
          session.historyAttemptId = null;
          return;
        }
        await invoke("connect_serial", {
          sessionId: params.paneId,
          hostId: params.hostId,
          path,
        });
        opened();
      } else if (kind === "telnet") {
        await invoke("connect_telnet", {
          sessionId: params.paneId,
          hostId: params.hostId,
          cols,
          rows,
        });
        opened();
      } else if (params.hostId && !params.hostId.startsWith("direct_")) {
        await connectSavedTerminal(
          {
            sessionId: params.paneId,
            hostId: params.hostId,
            detectOs: !savedHost?.os,
            cols,
            rows,
          },
          () => destroyed || session.closed,
        );
      } else {
        const config = {
          host: params.hostAddress || "",
          port: params.hostPort || 22,
          username: params.hostUsername || "root",
          password: null,
          privateKey: null,
          passphrase: null,
          detectOs: false,
        };
        await invoke("connect", {
          sessionId: params.paneId,
          config,
          cols,
          rows,
        });
      }
    } catch (error) {
      await finishHistoryAttempt(
        session.historyAttemptId,
        "failed",
        String(error),
      );
      session.historyAttemptId = null;
      throw error;
    }
  };

  // The socket or port is open: the terminal shows the login exchange while auto-fill runs.
  const opened = () =>
    void import("@tauri-apps/api/event").then(({ emit }) =>
      emit("ssh-progress", { sessionId: params.paneId, step: "opened" }),
    );

  if (stream)
    session.reconnect = async () => {
      clearReconnect();
      destroyed = false;
      triesSinceConnected = 0;
      await doConnect(false, true);
    };

  const MAX_RECONNECT_ATTEMPTS = 2;
  const RECONNECT_COUNTDOWN = 5;

  // Retries since the session last reached connected: a Telnet socket can open and then
  // close before login, which must still use up the attempts.
  let triesSinceConnected = 0;

  const startReconnect = () => {
    if (destroyed) return;
    let attempt = triesSinceConnected + 1;
    if (attempt > MAX_RECONNECT_ATTEMPTS) {
      update(params.tabId, params.paneId, "failed");
      updateReconnect(params.tabId, params.paneId, null);
      return;
    }
    let countdownTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };

    reconnectCleanup = cleanup;

    const doRetry = async () => {
      cleanup();
      if (destroyed) return;
      triesSinceConnected = attempt;

      try {
        await doConnect(true);
      } catch (error) {
        attempt++;
        if (
          error instanceof ConnectCancelled ||
          attempt > MAX_RECONNECT_ATTEMPTS ||
          destroyed
        ) {
          update(params.tabId, params.paneId, "failed");
          updateReconnect(params.tabId, params.paneId, null);
          return;
        }
        startCountdown();
      }
    };

    const startCountdown = () => {
      let remaining = RECONNECT_COUNTDOWN;

      const emit = () => {
        updateReconnect(params.tabId, params.paneId, {
          attempt,
          maxAttempts: MAX_RECONNECT_ATTEMPTS,
          countdown: remaining,
        });
      };

      update(params.tabId, params.paneId, "reconnecting");
      emit();

      countdownTimer = setInterval(() => {
        if (destroyed) {
          cleanup();
          return;
        }
        remaining--;
        if (remaining <= 0) {
          cleanup();
          doRetry();
        } else {
          emit();
        }
      }, 1000);
    };

    startCountdown();
  };

  try {
    const unlisten = await listen<{
      sessionId: string;
      type: string;
      data: string;
      os?: string;
    }>("ssh-output", (event) => {
      const { sessionId, type, data } = event.payload;
      if (sessionId !== params.paneId) return;

      switch (type) {
        case "connected": {
          void markHistoryConnected(session.historyAttemptId);
          triesSinceConnected = 0;
          clearReconnect();
          updateReconnect(params.tabId, params.paneId, null);
          update(params.tabId, params.paneId, "connected");
          // Credential saving, tunnels and OS detection are SSH-only.
          if (stream) break;
          const saving = savePendingCredentials(params.paneId);
          // This host's "With a terminal" tunnels come up with it (and again after a
          // reconnect), once a password typed just now is saved for them to log in with.
          if (params.hostId) {
            const hostId = params.hostId;
            void Promise.resolve(saving)
              .catch(() => {})
              .then(() => autoStartWithTerminal(hostId, params.paneId));
          }
          if (event.payload.os && params.hostId) {
            void useHostStore
              .getState()
              .updateHostOs(params.hostId, event.payload.os);
          }
          break;
        }
        case "output":
          xterm.write(data);
          void captureHistoryOutput(session.historyAttemptId, data);
          break;
        case "disconnected":
          dropPendingCredentials(params.paneId);
          void finishHistoryAttempt(
            session.historyAttemptId,
            "ended",
            "remote disconnected",
          );
          session.historyAttemptId = null;
          startReconnect();
          break;
        case "error":
          dropPendingCredentials(params.paneId);
          void finishHistoryAttempt(session.historyAttemptId, "failed", data);
          session.historyAttemptId = null;
          xterm.writeln(`\r\n\x1b[31mError: ${data}\x1b[0m`);
          update(params.tabId, params.paneId, "error");
          break;
      }
    });

    session.unlisten = unlisten;

    session.send = (data) => {
      // A closed session rejects; nothing to do.
      invoke(stream ? "stream_input" : "send_input", {
        sessionId: params.paneId,
        data,
      }).catch(() => {});
    };
    xterm.onData((data) => sendInput(session, data));

    let lastResize = { cols, rows };
    xterm.onResize(async ({ cols: newCols, rows: newRows }) => {
      if (newCols === lastResize.cols && newRows === lastResize.rows) return;
      lastResize = { cols: newCols, rows: newRows };
      try {
        await invoke(stream ? "stream_resize" : "resize", {
          sessionId: params.paneId,
          cols: newCols,
          rows: newRows,
        });
      } catch {
        // Session may have been closed
      }
    });

    await doConnect();
  } catch (err) {
    xterm.writeln(`\r\n\x1b[31mFailed to connect: ${err}\x1b[0m`);
    update(params.tabId, params.paneId, "error");
  }
}

async function connectLocal(session: Session) {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");

  const { params, xterm } = session;
  const cols = xterm.cols;
  const rows = xterm.rows;

  const update = useTerminalStore.getState().updatePaneConnectionStatus;
  update(params.tabId, params.paneId, "connecting");

  try {
    const attemptId = await beginHistoryAttempt(
      params.hostId,
      params.hostName,
      "local",
      params.paneId,
    );
    if (session.closed) {
      await finishHistoryAttempt(attemptId, "ended", "pane closed");
      return;
    }
    session.historyAttemptId = attemptId;
    const unlisten = await listen<{
      sessionId: string;
      type: string;
      data: string;
    }>("ssh-output", (event) => {
      const { sessionId, type, data } = event.payload;
      if (sessionId !== params.paneId) return;

      switch (type) {
        case "connected":
          void markHistoryConnected(session.historyAttemptId);
          update(params.tabId, params.paneId, "connected");
          break;
        case "output":
          xterm.write(data);
          void captureHistoryOutput(session.historyAttemptId, data);
          break;
        case "disconnected":
          void finishHistoryAttempt(
            session.historyAttemptId,
            "ended",
            "shell exited",
          );
          session.historyAttemptId = null;
          xterm.writeln(`\r\n\x1b[33mShell exited\x1b[0m`);
          update(params.tabId, params.paneId, "disconnected");
          break;
        case "error":
          void finishHistoryAttempt(session.historyAttemptId, "failed", data);
          session.historyAttemptId = null;
          xterm.writeln(`\r\n\x1b[31mError: ${data}\x1b[0m`);
          update(params.tabId, params.paneId, "error");
          break;
      }
    });

    session.unlisten = unlisten;

    session.send = (data) => {
      invoke("send_input_local", { sessionId: params.paneId, data }).catch(
        () => {},
      );
    };
    xterm.onData((data) => sendInput(session, data));

    let lastResize = { cols, rows };
    xterm.onResize(async ({ cols: newCols, rows: newRows }) => {
      if (newCols === lastResize.cols && newRows === lastResize.rows) return;
      lastResize = { cols: newCols, rows: newRows };
      try {
        await invoke("resize_local", {
          sessionId: params.paneId,
          cols: newCols,
          rows: newRows,
        });
      } catch {
        // Session may have been closed
      }
    });

    await invoke("connect_local", {
      sessionId: params.paneId,
      shell: params.shell || null,
      cols,
      rows,
    });
    // The grid may have changed while the shell started (a refit before the
    // listener existed, or before the session could take a resize).
    if (xterm.cols !== cols || xterm.rows !== rows) {
      lastResize = { cols: xterm.cols, rows: xterm.rows };
      await invoke("resize_local", {
        sessionId: params.paneId,
        cols: xterm.cols,
        rows: xterm.rows,
      }).catch(() => {});
    }
  } catch (err) {
    await finishHistoryAttempt(session.historyAttemptId, "failed", String(err));
    session.historyAttemptId = null;
    xterm.writeln(`\r\n\x1b[31mFailed to start shell: ${err}\x1b[0m`);
    update(params.tabId, params.paneId, "error");
  }
}

export function attachSession(session: Session, reactEl: HTMLElement) {
  reactEl.appendChild(session.container);
  if (!session.opened) {
    session.xterm.open(session.container);
    session.opened = true;
    fitSessionSafe(session);
    if (session.params.connectionType === "local") {
      connectLocal(session);
    } else {
      connectViaTauri(session);
    }
  }

  const ro = new ResizeObserver(() => {
    if (session.resizeRaf) return;
    session.resizeRaf = requestAnimationFrame(() => {
      session.resizeRaf = 0;
      fitSessionSafe(session);
    });
  });
  ro.observe(session.container);
  session.resizeObserver = ro;
}

export function detachSession(session: Session, reactEl: HTMLElement) {
  session.resizeObserver?.disconnect();
  session.resizeObserver = null;
  if (reactEl.contains(session.container)) {
    reactEl.removeChild(session.container);
  }
}

export const getSession = (paneId: string) => sessions.get(paneId);

const BRACKETED_PASTE = "\x1b[200~";

/** Input typed in a pane: to its own shell, and to the tab's other panes while it broadcasts. */
/** Holds a break on a serial line (routers use it to enter their boot monitor). */
export async function sendBreak(session: Session): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("stream_break", { sessionId: session.params.paneId }).catch(
    () => {},
  );
}

export function sendInput(session: Session, data: string): void {
  session.send(data);
  // Replies describe this pane, so they never broadcast.
  if (!session.fanOut || TERMINAL_REPLY.test(data)) return;
  const tab = useTerminalStore
    .getState()
    .tabs.find((t) => t.id === session.params.tabId);
  if (!tab) return;
  const bracketed = data.startsWith(BRACKETED_PASTE);
  // Typing sends one key per event (Alt+Enter is ESC CR, its break at the end); a line
  // break with more text after it is a multi-line paste, raw when the source lacks bracketed paste.
  const rawPaste = !bracketed && /[\r\n](?!$)/.test(data);
  // A multi-line paste reaches a target only as a bracketed paste, or its lines would run.
  const multiLinePaste = rawPaste || (bracketed && /[\r\n]/.test(data));
  const safePaste = rawPaste ? `${BRACKETED_PASTE}${data}\x1b[201~` : data;
  let skipped = 0;
  for (const id of broadcastTargets(tab, session.params.paneId)) {
    const target = sessions.get(id);
    if (!target) continue;
    if (multiLinePaste && !target.xterm.modes.bracketedPasteMode) {
      skipped++;
      continue;
    }
    const sent = multiLinePaste ? safePaste : data;
    target.send(sent);
    target.suggestMenu?.sent(sent);
  }
  // A typed key that ends the line is the safe point for waiting panes to join.
  if (!bracketed && !rawPaste && /[\r\n]$/.test(data))
    useTerminalStore.getState().syncBroadcastPanes(tab.id);
  if (skipped)
    toast.warning(
      `Paste not sent to ${skipped} pane${skipped === 1 ? "" : "s"} without bracketed paste`,
    );
}

/**
 * Types `text` at the prompt like a paste; `run` also presses Enter. Returns false, without
 * typing anything, when inserting several lines into a shell that would run each one.
 */
export function insertIntoTerminal(
  term: Pick<XTerminal, "paste" | "input" | "focus"> & {
    modes: Pick<XTerminal["modes"], "bracketedPasteMode">;
  },
  text: string,
  run: boolean,
  /** focus: false for background runs, so typing elsewhere keeps its focus. */
  { focus = true }: { focus?: boolean } = {},
): "ok" | "unsafe-multiline" | "empty" {
  // Control characters (incl. ESC, so no fake bracketed-paste end) never reach the shell;
  // trailing newlines would run the command even when the user only inserts.
  const clean = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .replace(/\n+$/, "");
  // Nothing to type; with `run`, Enter would submit whatever is already at the prompt.
  if (!clean.trim()) return "empty";
  // Without bracketed paste, xterm sends each newline as Enter: the lines would run.
  if (!run && clean.includes("\n") && !term.modes.bracketedPasteMode) {
    return "unsafe-multiline";
  }
  term.paste(clean);
  if (run) term.input("\r");
  if (focus) term.focus();
  return "ok";
}

export type InsertResult = ReturnType<typeof insertIntoTerminal> | "no-pane";

/** Inserts into a pane's terminal. */
export function insertIntoPane(
  paneId: string,
  text: string,
  run: boolean,
  options?: { focus?: boolean; fanOut?: boolean },
): InsertResult {
  const session = sessions.get(paneId);
  if (!session) return "no-pane";
  // xterm fires onData synchronously from paste/input, so the flag covers exactly this insert.
  session.fanOut = options?.fanOut ?? true;
  try {
    return insertIntoTerminal(session.xterm, text, run, options);
  } finally {
    session.fanOut = true;
  }
}

export function getOrCreateSession(params: SessionParams): Session {
  const existing = sessions.get(params.paneId);
  if (existing) {
    existing.params.tabId = params.tabId;
    return existing;
  }
  const session = createSession(params);
  sessions.set(params.paneId, session);
  return session;
}

export function fitSession(paneId: string) {
  const session = sessions.get(paneId);
  if (!session) return;
  fitSessionSafe(session);
}

function fitSessionSafe(session: Session) {
  const el = session.container;
  if (el.clientWidth === 0 || el.clientHeight === 0) return;
  const { xterm, fitAddon } = session;
  const buffer = xterm.buffer.active;
  const wasAtBottom = buffer.baseY - buffer.viewportY <= 0;
  try {
    fitAddon.fit();
  } catch {
    /* container may not be sized yet */
  }
  if (wasAtBottom) xterm.scrollToBottom();
}

let fontsLoaded = false;
/** Terminals opened before this settles use the system font, then switch (and re-measure). */
export const terminalFontsReady = loadFonts(FONT_FAMILIES).then(() => {
  fontsLoaded = true;
  applyAppearance();
});

function currentAppearance() {
  const { settings } = useSettingsStore.getState();
  const options = xtermOptions(
    settings,
    resolveTerminalTheme(
      useThemeStore.getState().currentTheme,
      settings.terminalScheme,
      settings.customSchemes,
    ),
  );
  return fontsLoaded ? options : { ...options, fontFamily: "monospace" };
}

/** Applies the appearance settings and theme to every open terminal. */
function applyAppearance() {
  const options = currentAppearance();
  for (const session of sessions.values()) {
    const { fontFamily, fontSize } = session.xterm.options;
    Object.assign(session.xterm.options, options);
    session.container.style.background = options.theme.background;
    // A new font changes the cell size, so the grid must be refitted.
    if (fontFamily !== options.fontFamily || fontSize !== options.fontSize)
      fitSessionSafe(session);
  }
}

useThemeStore.subscribe((state, prev) => {
  if (state.currentTheme !== prev.currentTheme) applyAppearance();
});

useSettingsStore.subscribe(({ settings: s }, { settings: p }) => {
  if (
    s.fontFamily !== p.fontFamily ||
    s.fontSize !== p.fontSize ||
    s.cursorStyle !== p.cursorStyle ||
    s.cursorBlink !== p.cursorBlink ||
    s.scrollback !== p.scrollback ||
    s.terminalScheme !== p.terminalScheme ||
    s.customSchemes !== p.customSchemes
  )
    applyAppearance();
});

function startHighlighting(session: Session) {
  session.highlighter = attachHighlighter(session.xterm, {
    rules: useSettingsStore.getState().settings.highlightRules,
    onNotify: (line) =>
      // One notice per pane, replaced by the next match, so a flood of matches stays one toast.
      toast(session.params.hostName, {
        id: `highlight-${session.params.paneId}`,
        description: line,
      }),
  });
}

function startSuggestMenu(session: Session) {
  const paths = createPathSuggestions({
    list: async (cwd, dir) => {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<DirEntry[]>("shell_list_dir", {
        sessionId: session.params.paneId,
        cwd,
        dir,
      });
    },
    cwd: session.shell.cwd,
    // A local shell's folder comes from the shell process itself.
    needsCwd: session.params.connectionType !== "local",
  });
  const installed = createInstalledCommands(
    async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<string[]>("shell_list_commands", {
        sessionId: session.params.paneId,
      });
    },
    // An SSH listing reads whole bin folders over the pane's own link: rarely.
    session.params.connectionType === "local" ? undefined : 600_000,
  );
  session.suggestMenu = attachSuggestMenu(session.xterm, {
    container: session.container,
    input: session.shell.input,
    suggest: (prefix) => {
      const kind = session.params.connectionType;
      const shell = kind !== "serial" && kind !== "telnet";
      const rows = shell ? paths.matches(prefix) : [];
      const all = useSettingsStore.getState().settings.suggestInstalledCommands;
      const names =
        all && shell && !prefix.includes(" ") ? installed.names() : [];
      return suggest(historyKey(session.params), prefix, rows, names);
    },
    send: (text) => sendInput(session, text),
    onSubmit: paths.reset,
    onSourcesChange: (cb) => {
      const stopHistory = onHistoryChange(cb);
      const stopSnippets = onSnippetsChange(cb);
      const stopPaths = paths.onChange(cb);
      const stopInstalled = installed.onChange(cb);
      return () => {
        stopHistory();
        stopSnippets();
        stopPaths();
        stopInstalled();
      };
    },
  });
}

/** The pane whose terminal has keyboard focus (focus can move without making it active). */
export function focusedPaneId(): string | null {
  const focused = document.activeElement;
  if (!focused) return null;
  for (const [id, s] of sessions) if (s.container.contains(focused)) return id;
  return null;
}

/** Scrolls a pane to its previous (-1) or next (1) command. */
export function jumpToCommand(paneId: string, direction: -1 | 1): void {
  const session = sessions.get(paneId);
  if (!session || session.shell.jump(direction)) return;
  toast("No commands in this pane yet", { id: "shell-marks" });
}

useSettingsStore.subscribe(({ settings: s }, { settings: p }) => {
  if (s.autosuggestEnabled === p.autosuggestEnabled) return;
  for (const session of sessions.values()) {
    session.suggestMenu?.dispose();
    session.suggestMenu = null;
    if (s.autosuggestEnabled && !session.closed) startSuggestMenu(session);
  }
});

let highlightTimer: ReturnType<typeof setTimeout> | undefined;

useSettingsStore.subscribe(({ settings: s }, { settings: p }) => {
  if (s.highlightEnabled !== p.highlightEnabled) {
    clearTimeout(highlightTimer);
    for (const session of sessions.values()) {
      session.highlighter?.dispose();
      session.highlighter = null;
      if (s.highlightEnabled && !session.closed) startHighlighting(session);
    }
  } else if (s.highlightEnabled && s.highlightRules !== p.highlightRules) {
    // Rules change per keystroke while editing; recolor once the edits settle.
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      const { highlightRules } = useSettingsStore.getState().settings;
      for (const session of sessions.values())
        session.highlighter?.refresh(highlightRules);
    }, 300);
  }
});

export async function destroySession(paneId: string) {
  const closing = sessions.get(paneId);
  if (closing) {
    closing.closed = true;
    // No colors, timers or notices for a pane that's going away.
    closing.highlighter?.dispose();
    closing.highlighter = null;
    closing.suggestMenu?.dispose();
    closing.suggestMenu = null;
    closing.shell.dispose();
  }
  forgetSession(paneId);
  // Forward definitions remain saved, but their listeners belong to this pane.
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("stop_port_forwards_for_owner", { ownerPaneId: paneId });
  } catch {
    // Continue disposing the terminal if forwarding is already stopped.
  }

  const session = sessions.get(paneId);
  if (!session) return;
  session.cancelReconnect?.();
  await finishHistoryAttempt(session.historyAttemptId, "ended", "pane closed");
  session.historyAttemptId = null;
  session.resizeObserver?.disconnect();
  if (session.resizeRaf) cancelAnimationFrame(session.resizeRaf);

  session.unlisten?.();

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const kind = session.params.connectionType;
    if (kind === "local") {
      await invoke("disconnect_local", { sessionId: paneId });
    } else if (kind === "telnet" || kind === "serial") {
      await invoke("stream_disconnect", { sessionId: paneId });
    } else {
      await invoke("disconnect", { sessionId: paneId });
    }
  } catch {
    // Ignore — session may already be closed
  }

  session.xterm.dispose();
  sessions.delete(paneId);
}
