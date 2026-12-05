import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(
    async (_cmd: string, _args?: unknown): Promise<unknown> => null,
  ),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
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

import { useHostStore } from "@/stores/hosts/hostStore";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import {
  answerProxyCommand,
  proxyCommandAllowed,
  useProxyCommandAsks,
} from "./proxyCommand";

const COMMAND = {
  id: "p1",
  name: "cloudflared",
  kind: "command",
  command: "cloudflared access ssh --hostname %h",
};
const proxyIs = (info: unknown) =>
  mocks.invoke.mockImplementation(async (cmd: string) =>
    cmd === "effective_proxy_for_host" ? info : undefined,
  );
const asked = () => useProxyCommandAsks.getState().queue;
const approvals = () =>
  useSettingsStore.getState().settings.proxyCommandApprovals;

beforeAll(() => useSettingsStore.getState().initSettings());

beforeEach(() => {
  mocks.invoke.mockReset();
  useProxyCommandAsks.setState({ queue: [] });
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, proxyCommandApprovals: {} },
  }));
  useHostStore.setState({
    hosts: [{ id: "h1", name: "db" }],
  } as never);
});

describe("proxyCommandAllowed", () => {
  it("never asks without a command proxy", async () => {
    proxyIs(null);
    expect(await proxyCommandAllowed("h1")).toBe(true);
    proxyIs({ id: "s1", name: "corp", kind: "socks5", command: null });
    expect(await proxyCommandAllowed("h1")).toBe(true);
    expect(asked()).toHaveLength(0);
    expect(mocks.invoke).toHaveBeenCalledWith("effective_proxy_for_host", {
      hostId: "h1",
    });
  });

  it("asks for an unapproved command and records the approval", async () => {
    proxyIs(COMMAND);
    const answer = proxyCommandAllowed("h1");
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    expect(asked()[0]).toMatchObject({
      host: "db",
      proxy: "cloudflared",
      command: COMMAND.command,
    });
    answerProxyCommand(true);
    expect(await answer).toBe(true);
    expect(approvals()).toEqual({ p1: COMMAND.command });
    expect(mocks.invoke).toHaveBeenCalledWith("set_proxy_command_approvals", {
      approvals: { p1: COMMAND.command },
    });
    // Approved now: no second question.
    expect(await proxyCommandAllowed("h1")).toBe(true);
    expect(asked()).toHaveLength(0);
  });

  it("asks again after the command changes", async () => {
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, proxyCommandApprovals: { p1: "old" } },
    }));
    proxyIs(COMMAND);
    const answer = proxyCommandAllowed("h1");
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    answerProxyCommand(false);
    expect(await answer).toBe(false);
  });

  it("cancel records nothing", async () => {
    proxyIs(COMMAND);
    const answer = proxyCommandAllowed("h1");
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    answerProxyCommand(false);
    expect(await answer).toBe(false);
    expect(approvals()).toEqual({});
  });

  it("a route that can't be resolved is left to the connect to report", async () => {
    mocks.invoke.mockImplementation(async () => {
      throw new Error('Proxy "gone" is unavailable');
    });
    expect(await proxyCommandAllowed("h1")).toBe(true);
  });
});
