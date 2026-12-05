import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    entries: async () => [],
    set: async () => {},
    save: async () => {},
  }),
}));
vi.mock("@/lib/db/db");
vi.mock("@/lib/crypto/crypto");
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: { getState: () => ({ user: { id: "u1" } }) },
}));
vi.mock("@/lib/common/device", () => ({
  getDeviceId: async () => "00000000-0000-4000-8000-000000000001",
}));

import {
  answerProxyCommand,
  useProxyCommandAsks,
} from "@/lib/terminal/proxyCommand";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import type { ForwardView } from "./portForwardingStore";
import { usePortForwardingStore } from "./portForwardingStore";

const view: ForwardView = {
  definition: {
    id: "forward-1",
    hostId: "host-1",
    mode: "local",
    name: "web",
    localPort: 8080,
    remoteBindAddress: null,
    remotePort: null,
    destinationHost: "localhost",
    destinationPort: 80,
    autoStart: "off",
  },
  status: { state: "stopped" },
};

beforeEach(() => {
  mocks.invoke.mockReset();
  useProxyCommandAsks.setState({ queue: [] });
});

describe("portForwardingStore proxy command", () => {
  it("a refused proxy command never starts the forward", async () => {
    mocks.invoke.mockResolvedValue(undefined);
    await useSettingsStore.getState().initSettings();
    mocks.invoke.mockResolvedValueOnce([view]);
    await usePortForwardingStore.getState().loadForwards("host-1");
    mocks.invoke.mockImplementation(async (cmd: string) =>
      cmd === "effective_proxy_for_host"
        ? { id: "p1", name: "cf", kind: "command", command: "cloudflared" }
        : undefined,
    );
    const starting = usePortForwardingStore
      .getState()
      .startForward("forward-1", "pane-1")
      .catch((e: unknown) => e);
    await vi.waitFor(() =>
      expect(useProxyCommandAsks.getState().queue).toHaveLength(1),
    );
    answerProxyCommand(false);
    await starting;
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "start_port_forward",
      expect.anything(),
    );
  });
});
