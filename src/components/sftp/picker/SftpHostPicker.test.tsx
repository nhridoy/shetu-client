// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));

import { useHostStore } from "@/stores/hosts/hostStore";
import SftpHostPicker from "./SftpHostPicker";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("SftpHostPicker", () => {
  it("sftp picker lists only SSH hosts", () => {
    useHostStore.setState({
      hosts: [
        { id: "a", name: "web", address: "" },
        { id: "b", name: "router", address: "", protocol: "telnet" },
        { id: "c", name: "db", address: "", protocol: "ssh" },
      ],
    } as never);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(<SftpHostPicker onConnect={() => {}} onClose={() => {}} />),
    );
    expect(document.body.textContent).toContain("web");
    expect(document.body.textContent).toContain("db");
    expect(document.body.textContent).not.toContain("router");
    act(() => root.unmount());
  });

  it("an address saved only for telnet still offers a direct SSH connect", () => {
    useHostStore.setState({
      hosts: [
        { id: "b", name: "router", address: "10.0.0.9", protocol: "telnet" },
      ],
    } as never);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(<SftpHostPicker onConnect={() => {}} onClose={() => {}} />),
    );
    const field = document.querySelector("input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(field, "10.0.0.9");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("Connect to 10.0.0.9");
    act(() => root.unmount());
  });
});
