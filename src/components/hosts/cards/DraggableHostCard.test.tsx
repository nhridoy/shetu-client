// @vitest-environment happy-dom
import { DragDropProvider } from "@dnd-kit/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { useHostPingStore } from "@/stores/hosts/hostPingStore";
import type { Host } from "@/stores/hosts/hostStore";
import { DraggableHostCard } from "./DraggableHostCard";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function render(host: Partial<Host>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <DragDropProvider>
        <DraggableHostCard
          host={
            { id: "h1", name: "box", tags: [], createdAt: "1", ...host } as Host
          }
          index={0}
          onConnect={() => {}}
          onEdit={() => {}}
          onDelete={() => {}}
        />
      </DragDropProvider>,
    ),
  );
  return { container, unmount: () => act(() => root.unmount()) };
}

describe("DraggableHostCard protocol", () => {
  it("telnet card shows Telnet and no ping button", () => {
    const { container, unmount } = render({ protocol: "telnet" });
    expect(container.textContent).toContain("Telnet");
    expect(container.textContent).not.toContain("SSH");
    expect(container.querySelector('button[title="Ping host"]')).toBeNull();
    unmount();
  });

  it("a telnet card never shows an SSH ping result", () => {
    // A ping that finished after the host was saved as Telnet.
    useHostPingStore.setState({ pings: { h1: { status: "reachable" } } });
    const { container, unmount } = render({ protocol: "telnet" });
    expect(container.textContent).not.toContain("Reachable");
    unmount();
    useHostPingStore.setState({ pings: {} });
  });

  it("an SSH card keeps its label and ping button", () => {
    const { container, unmount } = render({});
    expect(container.textContent).toContain("SSH");
    expect(container.querySelector('button[title="Ping host"]')).not.toBeNull();
    unmount();
  });

  it("serial card shows path and baud", () => {
    const { container, unmount } = render({
      protocol: "serial",
      address: "/dev/ttyUSB0",
      serial: {
        path: "/dev/ttyUSB0",
        baud: 115200,
        dataBits: 8,
        parity: "none",
        stopBits: 1,
        flow: "none",
      },
    });
    expect(container.textContent).toContain("Serial");
    expect(container.textContent).toContain("/dev/ttyUSB0 · 115200");
    expect(container.querySelector('button[title="Ping host"]')).toBeNull();
    expect(
      container.querySelector('button[title="Change serial port…"]'),
    ).not.toBeNull();
    unmount();
  });
});
