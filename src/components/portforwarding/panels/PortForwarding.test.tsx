// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));

import { useHostStore } from "@/stores/hosts/hostStore";
import { usePortForwardingStore } from "@/stores/portforwarding/portForwardingStore";
import PortForwarding from "./PortForwarding";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("PortForwarding", () => {
  it("a telnet host gets no port forwards", async () => {
    useHostStore.setState({
      hosts: [{ id: "h1", name: "router", protocol: "telnet" }],
    } as never);
    usePortForwardingStore.setState({ loadForwards: vi.fn(async () => {}) });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<PortForwarding hostId="h1" />));
    expect(container.textContent).toContain("Port forwards need an SSH host");
    act(() => root.unmount());
  });

  it("a forward still running after the host became telnet can be stopped", async () => {
    useHostStore.setState({
      hosts: [{ id: "h1", name: "router", protocol: "telnet" }],
    } as never);
    usePortForwardingStore.setState({
      loadForwards: vi.fn(async () => {}),
      isLoading: false,
      forwards: [
        {
          id: "f1",
          hostId: "h1",
          mode: "local",
          name: "db",
          localPort: 5432,
          remoteBindAddress: null,
          remotePort: null,
          destinationHost: "127.0.0.1",
          destinationPort: 5432,
          autoStart: "off",
          status: { state: "active" },
        },
      ],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<PortForwarding hostId="h1" />));
    expect(
      [...container.querySelectorAll("button")].some((b) =>
        /stop/i.test(b.textContent ?? b.getAttribute("aria-label") ?? ""),
      ),
    ).toBe(true);
    act(() => root.unmount());
  });
});
