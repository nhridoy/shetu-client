// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  invoke: vi.fn(),
  ask: vi.fn(),
  remember: vi.fn(),
  choices: {} as Record<string, string>,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: m.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    open() {}
    onData() {}
    onResize() {}
    onBell() {}
    write() {}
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
vi.mock("./autosuggest");
vi.mock("./agentForwarding", () => ({
  connectSavedTerminal: vi.fn(),
  ConnectCancelled: class extends Error {},
}));
vi.mock("./sessionHistory", () => ({
  beginHistoryAttempt: vi.fn(async () => "a1"),
  captureHistoryOutput: vi.fn(),
  finishHistoryAttempt: vi.fn(),
  markHistoryConnected: vi.fn(),
}));
vi.mock("./serialPortAsk", () => ({
  askSerialPort: m.ask,
  rememberSerialPort: m.remember,
  serialPortChoice: (id: string) => m.choices[id],
}));

import { useHostStore } from "@/stores/hosts/hostStore";
import {
  attachSession,
  destroySession,
  getOrCreateSession,
  sendBreak,
} from "./sessionManager";

const PORTS = [{ path: "/dev/ttyACM0", description: "FTDI" }];

function open(automatic?: boolean) {
  useHostStore.setState({
    hosts: [
      {
        id: "h1",
        name: "console",
        protocol: "serial",
        serial: { path: "/dev/ttyUSB0", baud: 9600 },
      },
    ],
  } as never);
  const session = getOrCreateSession({
    paneId: "p1",
    tabId: "t1",
    hostId: "h1",
    hostName: "console",
    automatic,
  });
  attachSession(session, document.body);
  return session;
}

beforeEach(async () => {
  await destroySession("p1");
  vi.clearAllMocks();
  m.choices = {};
  m.invoke.mockImplementation(async (cmd: string) =>
    cmd === "serial_ports" ? PORTS : undefined,
  );
});

describe("serial tabs", () => {
  it("missing port asks on a manual connect and remembers the choice", async () => {
    m.ask.mockResolvedValue("/dev/ttyACM0");
    open();
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith("connect_serial", {
        sessionId: "p1",
        hostId: "h1",
        path: "/dev/ttyACM0",
      }),
    );
    expect(m.ask).toHaveBeenCalledWith("console", PORTS, "/dev/ttyUSB0");
    expect(m.remember).toHaveBeenCalledWith("h1", "/dev/ttyACM0");
  });

  it("a pane closed while the picker is open connects nothing", async () => {
    let pick: (p: string) => void = () => {};
    m.ask.mockReturnValue(new Promise((r) => (pick = r)));
    open();
    await vi.waitFor(() => expect(m.ask).toHaveBeenCalled());
    await destroySession("p1");
    pick("/dev/ttyACM0");
    await new Promise((r) => setTimeout(r, 0));
    expect(m.invoke).not.toHaveBeenCalledWith(
      "connect_serial",
      expect.anything(),
    );
  });

  it("a port that is present connects without asking", async () => {
    m.choices.h1 = "/dev/ttyACM0";
    open();
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith("connect_serial", {
        sessionId: "p1",
        hostId: "h1",
        path: "/dev/ttyACM0",
      }),
    );
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("cancelling the picker connects nothing", async () => {
    m.ask.mockResolvedValue(null);
    open();
    await vi.waitFor(() => expect(m.ask).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(m.invoke).not.toHaveBeenCalledWith(
      "connect_serial",
      expect.anything(),
    );
    expect(m.remember).not.toHaveBeenCalled();
  });

  it("restored serial pane never opens the port picker", async () => {
    open(true);
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith("connect_serial", {
        sessionId: "p1",
        hostId: "h1",
        path: null,
      }),
    );
    expect(m.ask).not.toHaveBeenCalled();
    expect(m.invoke).not.toHaveBeenCalledWith("serial_ports");
  });

  it("sendBreak calls stream_break and closing calls stream_disconnect", async () => {
    m.choices.h1 = "/dev/ttyACM0";
    const session = open();
    await vi.waitFor(() =>
      expect(m.invoke).toHaveBeenCalledWith(
        "connect_serial",
        expect.anything(),
      ),
    );
    await sendBreak(session);
    expect(m.invoke).toHaveBeenCalledWith("stream_break", { sessionId: "p1" });
    await destroySession("p1");
    expect(m.invoke).toHaveBeenCalledWith("stream_disconnect", {
      sessionId: "p1",
    });
  });
});
