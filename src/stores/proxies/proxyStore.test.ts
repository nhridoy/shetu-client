import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../../lib/db/db");
vi.mock("../../lib/crypto/crypto");
vi.mock("../../lib/common/device", () => ({ getDeviceId: async () => "d1" }));
vi.mock("../auth/authStore", () => ({
  useAuthStore: { getState: () => ({ user: { id: "u1", email: "a@b.c" } }) },
}));

import { deleteRow, listRows, notifyLocalMutation } from "../../lib/db/db";
import { useVaultStore } from "../vault/vaultStore";
import { useProxyStore } from "./proxyStore";

const row = {
  id: "p1",
  revision: 1,
  vault_id: "v1",
  created_at: "1970-01-01T00:00:01.000Z",
  updated_at: "1970-01-01T00:00:01.000Z",
  deleted_at: null,
  name: "corp",
  sort_order: 0,
  data: "enc",
};

beforeEach(() => {
  useProxyStore.setState({ proxies: [], isLoading: false, error: null });
  vi.clearAllMocks();
  useVaultStore.setState({ currentVaultId: "v1" });
  h.invoke.mockImplementation(async (cmd: string, args: { name?: string }) =>
    cmd === "proxy_save" ? { ...row, name: args.name } : null,
  );
});

describe("proxyStore", () => {
  it("lists proxies from plain columns", async () => {
    vi.mocked(listRows).mockResolvedValue([row]);
    await useProxyStore.getState().fetchProxies("v1");
    expect(listRows).toHaveBeenCalledWith("proxies", "v1");
    expect(useProxyStore.getState().proxies).toEqual([
      {
        id: "p1",
        name: "corp",
        vaultId: "v1",
        sortOrder: 0,
        createdAt: row.created_at,
      },
    ]);
  });

  it("saves through Rust and announces the change", async () => {
    const patch = { kind: "socks5", host: "proxy.corp", port: 1080 };
    const id = await useProxyStore
      .getState()
      .saveProxy({ vaultId: "v1", name: "corp", patch });
    expect(id).toBe("p1");
    expect(h.invoke).toHaveBeenCalledWith("proxy_save", {
      id: null,
      vaultId: "v1",
      name: "corp",
      patch,
      deviceId: "d1",
    });
    expect(notifyLocalMutation).toHaveBeenCalledWith("proxies", "v1");
    expect(useProxyStore.getState().proxies.map((p) => p.id)).toEqual(["p1"]);
  });

  it("updating keeps one entry; deleting removes it", async () => {
    await useProxyStore
      .getState()
      .saveProxy({ vaultId: "v1", name: "corp", patch: {} });
    await useProxyStore
      .getState()
      .saveProxy({ id: "p1", vaultId: "v1", name: "renamed", patch: {} });
    expect(useProxyStore.getState().proxies).toHaveLength(1);
    expect(useProxyStore.getState().proxies[0].name).toBe("renamed");
    await useProxyStore.getState().deleteProxy("p1");
    expect(deleteRow).toHaveBeenCalledWith("proxies", "p1");
    expect(useProxyStore.getState().proxies).toEqual([]);
  });

  it("reads the view and usage from Rust", async () => {
    h.invoke.mockImplementation(async (cmd: string) =>
      cmd === "proxy_usage" ? { hosts: 2, groups: 1 } : { kind: "http" },
    );
    expect(await useProxyStore.getState().getDecryptedProxy("p1")).toEqual({
      kind: "http",
    });
    expect(await useProxyStore.getState().proxyUsage("p1", "v1")).toEqual({
      hosts: 2,
      groups: 1,
    });
    expect(h.invoke).toHaveBeenCalledWith("proxy_usage", {
      proxyId: "p1",
      vaultId: "v1",
    });
  });
});
