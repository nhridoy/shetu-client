// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

type Output = { sessionId: string; type: string; data: string };
const m = vi.hoisted(() => ({
  invoke: vi.fn(),
  begin: vi.fn(),
  connectSaved: vi.fn(),
  autoStart: vi.fn(),
  savePending: vi.fn(),
  handler: null as null | ((e: { payload: Output }) => void),
  written: [] as string[],
  onData: null as null | ((d: string) => void),
  emit: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: m.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((_: string, h: (e: { payload: Output }) => void) => {
    m.handler = h;
    return Promise.resolve(() => {});
  }),
  emit: m.emit,
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    open() {}
    onData(cb: (d: string) => void) {
      m.onData = cb;
    }
    onResize() {}
    onBell() {}
    write(d: string) {
      m.written.push(d);
    }
    writeln() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("./shellIntegration");
vi.mock("./suggestMenu");
vi.mock("./agentForwarding", () => ({
  connectSavedTerminal: m.connectSaved,
  ConnectCancelled: class extends Error {},
}));
vi.mock("@/lib/forwarding/autoStart", () => ({
  autoStartWithTerminal: m.autoStart,
}));
vi.mock("./pendingCredentials", () => ({
  dropPendingCredentials: vi.fn(),
  forgetSession: vi.fn(),
  savePendingCredentials: m.savePending,
}));
vi.mock("./sessionHistory", () => ({
  beginHistoryAttempt: m.begin,
  captureHistoryOutput: vi.fn(),
  finishHistoryAttempt: vi.fn(),
  markHistoryConnected: vi.fn(),
}));

import { useHostStore } from "@/stores/hosts/hostStore";
import {
  attachSession,
  destroySession,
  getOrCreateSession,
  sendInput,
} from "./sessionManager";

const emit = (type: string, data = "") =>
  m.handler?.({ payload: { sessionId: "p1", type, data } });

async function openTelnet() {
  useHostStore.setState({
    hosts: [{ id: "h1", name: "router", protocol: "telnet" }],
  } as never);
  const session = getOrCreateSession({
    paneId: "p1",
    tabId: "t1",
    hostId: "h1",
    hostName: "router",
  });
  attachSession(session, document.body);
  await vi.waitFor(() =>
    expect(m.invoke).toHaveBeenCalledWith("connect_telnet", {
      sessionId: "p1",
      hostId: "h1",
      cols: 80,
      rows: 24,
    }),
  );
  return session;
}

beforeEach(async () => {
  await destroySession("p1");
  vi.clearAllMocks();
  m.invoke.mockResolvedValue(undefined);
  m.begin.mockResolvedValue("a1");
  m.written = [];
  m.handler = null;
});

describe("telnet tabs", () => {
  it("an open telnet socket lifts the connecting screen before login finishes", async () => {
    await openTelnet();
    await vi.waitFor(() =>
      expect(m.emit).toHaveBeenCalledWith("ssh-progress", {
        sessionId: "p1",
        step: "opened",
      }),
    );
  });

  it("closes before login count against the retry limit", async () => {
    await openTelnet();
    vi.useFakeTimers();
    try {
      const dials = () =>
        m.invoke.mock.calls.filter((c) => c[0] === "connect_telnet").length;
      // The socket opens each time, but the server hangs up before login finishes.
      for (let i = 0; i < 4; i++) {
        emit("disconnected");
        await vi.advanceTimersByTimeAsync(6000);
      }
      expect(dials()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Reconnect on a failed telnet pane connects over Telnet again", async () => {
    const session = await openTelnet();
    expect(session.reconnect).toBeTypeOf("function");
    await session.reconnect?.();
    expect(
      m.invoke.mock.calls.filter((c) => c[0] === "connect_telnet"),
    ).toHaveLength(2);
    expect(m.connectSaved).not.toHaveBeenCalled();
  });

  it("a telnet host connects with connect_telnet and types with stream_input", async () => {
    const session = await openTelnet();
    expect(m.connectSaved).not.toHaveBeenCalled();
    emit("connected");
    sendInput(session, "ls\r");
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith("stream_input", {
        sessionId: "p1",
        data: "ls\r",
      }),
    );
    expect(m.invoke).not.toHaveBeenCalledWith("send_input", expect.anything());
  });

  it("telnet output before connected is shown and typing is sent", async () => {
    const session = await openTelnet();
    emit("output", "login: ");
    expect(m.written).toContain("login: ");
    sendInput(session, "admin\r");
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith("stream_input", {
        sessionId: "p1",
        data: "admin\r",
      }),
    );
  });

  it("telnet connected doesn't auto-start port forwards", async () => {
    await openTelnet();
    emit("connected");
    await new Promise((r) => setTimeout(r, 0));
    expect(m.autoStart).not.toHaveBeenCalled();
    expect(m.savePending).not.toHaveBeenCalled();
  });

  it("closing a telnet pane calls stream_disconnect", async () => {
    await openTelnet();
    await destroySession("p1");
    expect(m.invoke).toHaveBeenCalledWith("stream_disconnect", {
      sessionId: "p1",
    });
    expect(m.invoke).not.toHaveBeenCalledWith("disconnect", expect.anything());
  });

  it("telnet history records kind telnet", async () => {
    await openTelnet();
    expect(m.begin).toHaveBeenCalledWith("h1", "router", "telnet", "p1");
  });

  it("a host whose kind hasn't loaded yet is read from its payload", async () => {
    useHostStore.setState({
      hosts: [{ id: "h1", name: "router" }],
      getDecryptedHost: vi.fn(async () => ({ id: "h1", protocol: "telnet" })),
    } as never);
    const session = getOrCreateSession({
      paneId: "p1",
      tabId: "t1",
      hostId: "h1",
      hostName: "router",
    });
    attachSession(session, document.body);
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith(
        "connect_telnet",
        expect.anything(),
      ),
    );
  });
});
