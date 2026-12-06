import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/db/db");
vi.mock("../../lib/crypto/crypto");
vi.mock("../../lib/common/device", () => ({ getDeviceId: async () => "d1" }));
vi.mock("../auth/authStore", () => ({
  useAuthStore: {
    getState: () => ({ user: { id: "u1", email: "a@b.c" } }),
  },
}));
vi.mock("../keys/keyStore", () => ({
  useKeyStore: {
    getState: () => ({ getCredentialsForKey: vi.fn(async () => "PRIVATE") }),
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { decryptRowData } from "../../lib/crypto/crypto";
import { deleteRow, getRow, listRows, upsertRow } from "../../lib/db/db";
import { useVaultStore } from "../vault/vaultStore";
import { useHostStore } from "./hostStore";

const mockList = vi.mocked(listRows);
const mockGet = vi.mocked(getRow);
const mockUpsert = vi.mocked(upsertRow);
const mockDelete = vi.mocked(deleteRow);
const mockDecrypt = vi.mocked(decryptRowData);

beforeEach(() => {
  vi.clearAllMocks();
  useHostStore.setState({
    hosts: [],
    groups: [],
    selectedHost: null,
    isLoading: false,
    error: null,
  });
});

describe("hostStore", () => {
  it("fetchHosts lists hosts from plaintext columns", async () => {
    mockList.mockResolvedValue([
      {
        id: "h1",
        revision: 1,
        vault_id: "v1",
        created_at: "1970-01-01T00:00:01.000Z",
        updated_at: "1970-01-01T00:00:01.000Z",
        deleted_at: null,
        name: "prod",
        os: "linux",
        auth_type: "key",
        tags: '["prod","web"]',
        color: "#f00",
        group_id: "g1",
        key_id: "k1",
        sort_order: 0,
        data: "enc",
      },
    ]);
    await useHostStore.getState().fetchHosts("v1");
    expect(mockList).toHaveBeenCalledWith("hosts", "v1");
    const host = useHostStore.getState().hosts[0];
    expect(host.address).toBe("");
    expect(host.port).toBe(22);
    expect(host.username).toBeUndefined();
    expect(host.password).toBeUndefined();
    expect(host.groupId).toBe("g1");
    expect(host.tags).toEqual(["prod", "web"]);
    expect(host.color).toBe("#f00");
    expect(host.os).toBe("linux");
    expect(host.authType).toBe("key");
    expect(host.keyId).toBe("k1");
    expect(host.data).toBe("enc");
  });

  it("getDecryptedHost decrypts on demand from state, no db_get", async () => {
    mockList.mockResolvedValue([
      {
        id: "h1",
        revision: 1,
        vault_id: "v1",
        created_at: "1970-01-01T00:00:01.000Z",
        updated_at: "1970-01-01T00:00:01.000Z",
        deleted_at: null,
        name: "prod",
        os: null,
        auth_type: "password",
        tags: "[]",
        color: null,
        group_id: null,
        key_id: null,
        sort_order: 0,
        data: "enc",
      },
    ]);
    await useHostStore.getState().fetchHosts("v1");
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 2222,
      username: "root",
      password: "pw",
      jumpHostId: "bastion",
    });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockDecrypt).toHaveBeenCalledWith("enc");
    expect(host?.address).toBe("1.2.3.4");
    expect(host?.port).toBe(2222);
    expect(host?.username).toBe("root");
    expect(host?.password).toBe("pw");
    // A legacy single jump host reads as a one-hop chain.
    expect(host?.jumpChain).toEqual(["bastion"]);
    expect(host?.tags).toEqual([]);
  });

  it("getDecryptedHost falls back to db_get when not in state", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:01.000Z",
      deleted_at: null,
      name: "prod",
      os: null,
      auth_type: "password",
      tags: "[]",
      color: null,
      group_id: null,
      key_id: null,
      sort_order: 0,
      data: "enc",
    });
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 2222,
      username: "root",
      password: "pw",
    });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(mockGet).toHaveBeenCalledWith("hosts", "h1");
    expect(host?.address).toBe("1.2.3.4");
  });

  it("updateHostOs updates the in-memory host state", async () => {
    useHostStore.setState({
      hosts: [
        {
          id: "h1",
          name: "prod",
          address: "",
          port: 22,
          tags: [],
          sortOrder: 0,
          createdAt: "1",
          updatedAt: "1",
          vaultId: "v1",
          data: "enc",
        },
      ],
    });
    await useHostStore.getState().updateHostOs("h1", "linux");
    expect(useHostStore.getState().hosts[0].os).toBe("linux");
  });

  it("createHost passes plaintext payload with AAD hosts and upserts", async () => {
    mockUpsert.mockResolvedValue({
      id: "new",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
      deleted_at: null,
      sort_order: 0,
      data: "enc",
    });
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore
      .getState()
      .createHost({ name: "prod", address: "1.2.3.4", tags: ["web"] });
    const opts = mockUpsert.mock.calls[0][2] as {
      plaintext: string;
      recordType: string;
    };
    expect(JSON.parse(opts.plaintext)).toMatchObject({
      address: "1.2.3.4",
      port: null,
      username: "root",
    });
    expect(JSON.parse(opts.plaintext)).not.toHaveProperty("authType");
    expect(JSON.parse(opts.plaintext)).not.toHaveProperty("tags");
    expect(opts.recordType).toBe("hosts");
    expect(mockUpsert).toHaveBeenCalledWith(
      "hosts",
      expect.objectContaining({
        name: "prod",
        vault_id: "v1",
        auth_type: "password",
        tags: '["web"]',
      }),
      expect.objectContaining({ recordType: "hosts" }),
    );
    expect(useHostStore.getState().hosts.length).toBe(1);
  });

  it("stores a jump chain only inside encrypted host data and drops the legacy field", async () => {
    mockUpsert.mockResolvedValue({
      id: "target",
      vault_id: "v1",
      data: "encrypted",
      created_at: "2026-10-02T00:00:00Z",
      updated_at: "2026-10-02T00:00:00Z",
      sort_order: 0,
    } as never);
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore.getState().createHost({
      name: "target",
      address: "10.0.0.2",
      jumpChain: ["bastion", "jump2"],
    });
    const created = JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );
    expect(created.jumpChain).toEqual(["bastion", "jump2"]);
    expect(created).not.toHaveProperty("jumpHostId");
    expect(mockUpsert.mock.calls[0][1]).not.toHaveProperty("jump_host_id");

    mockGet.mockResolvedValue({
      id: "target",
      vault_id: "v1",
      data: "encrypted",
      name: "target",
      sort_order: 0,
    } as never);
    mockDecrypt.mockResolvedValue({
      address: "10.0.0.2",
      port: 22,
      username: "root",
      jumpHostId: "bastion",
    });
    await useHostStore.getState().updateHost("target", { jumpChain: [] });
    const updated = JSON.parse(
      (mockUpsert.mock.calls[1][2] as { plaintext: string }).plaintext,
    );
    expect(updated.jumpChain).toEqual([]);
    expect(updated).not.toHaveProperty("jumpHostId");
  });

  it("hosts read and write a proxy", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "h",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({ address: "a", proxy: { none: true } });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.proxy,
    ).toEqual({ none: true });
    mockDecrypt.mockResolvedValue({ address: "a" });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.proxy,
    ).toBeNull();
    mockUpsert.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      data: "encrypted",
      created_at: "1",
      updated_at: "1",
      sort_order: 0,
    } as never);
    await useHostStore.getState().updateHost("h1", { proxy: { id: "p1" } });
    const call = mockUpsert.mock.calls.at(-1);
    if (!call) throw new Error("no save recorded");
    expect(
      JSON.parse((call[2] as { plaintext: string }).plaintext).proxy,
    ).toEqual({ id: "p1" });
  });

  it("reads a missing jump chain as inherit and keeps junk visible", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "h",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({ address: "a", jumpHostId: null });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.jumpChain,
    ).toBeNull();
    // Junk is kept (shown as a missing host), so a save can't quietly drop the route.
    // Not a list, even if it names a real host: it must not save back as a working route.
    mockDecrypt.mockResolvedValue({ address: "a", jumpChain: "b" });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.jumpChain,
    ).toEqual([""]);
  });

  it("createHost stores connection options in encrypted payload", async () => {
    mockUpsert.mockResolvedValue({
      id: "new",
      vault_id: "v1",
      data: "enc",
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
      sort_order: 0,
    } as never);
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore.getState().createHost({
      name: "x",
      address: "1.2.3.4",
      keepaliveSecs: 0,
      forwardAgent: true,
      env: [{ name: "LANG", value: "C" }],
      startup: { snippetId: "s1" },
    });
    const plain = JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );
    expect(plain.keepaliveSecs).toBe(0);
    expect(plain.forwardAgent).toBe(true);
    expect(plain.env).toEqual([{ name: "LANG", value: "C" }]);
    expect(plain.startup).toEqual({ snippetId: "s1" });
    for (const k of ["keepaliveSecs", "forwardAgent", "env", "startup"])
      expect(mockUpsert.mock.calls[0][1]).not.toHaveProperty(k);
  });

  it("updateHost keeps connection options it did not patch", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 22,
      username: "root",
      env: [{ name: "LANG", value: "C" }],
      startup: { command: "ls" },
    });
    await useHostStore.getState().updateHost("h1", { name: "p2" });
    const plain = JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );
    expect(plain.env).toEqual([{ name: "LANG", value: "C" }]);
    expect(plain.startup).toEqual({ command: "ls" });
  });

  it.each([
    ["key", "both"],
    ["both", "both"],
    ["none", "password"],
    ["inherit", "password"],
    ["password", "password"],
  ])(
    "updateHost with passwordAuth turns %s into %s from the row it read",
    async (stored, saved) => {
      mockGet.mockResolvedValue({
        id: "h1",
        vault_id: "v1",
        name: "prod",
        sort_order: 0,
        auth_type: stored,
        data: "enc",
      } as never);
      mockDecrypt.mockResolvedValue({ address: "1.2.3.4" });
      await useHostStore
        .getState()
        .updateHost("h1", { password: "pw" }, { passwordAuth: true });
      expect(
        (mockUpsert.mock.calls[0][1] as { auth_type: string }).auth_type,
      ).toBe(saved);
    },
  );

  it("updateHostGroup waits for a save already running on the same host", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      data: "enc",
    } as never);
    let release: (v: Record<string, unknown>) => void = () => {};
    mockDecrypt.mockReturnValue(new Promise((r) => (release = r)));
    mockUpsert.mockResolvedValue({ data: "enc2" } as never);
    const order: string[] = [];
    mockUpsert.mockImplementation((async () => {
      order.push("save");
      return { data: "enc2" };
    }) as never);
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd === "db_update_host_group") order.push("move");
    }) as never);
    const save = useHostStore.getState().updateHost("h1", { name: "p2" });
    const move = useHostStore.getState().updateHostGroup("h1", "g2");
    await Promise.resolve();
    release({ address: "a" });
    await Promise.all([save, move]);
    expect(order).toEqual(["save", "move"]);
  });

  it("getDecryptedHost returns connection options", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({
      address: "a",
      keepaliveSecs: 45,
      forwardAgent: true,
      env: [{ name: "A", value: "b" }],
      startup: { snippetId: "s1" },
    });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(host?.keepaliveSecs).toBe(45);
    expect(host?.forwardAgent).toBe(true);
    expect(host?.env).toEqual([{ name: "A", value: "b" }]);
    expect(host?.startup).toEqual({ snippetId: "s1" });
  });

  it("getDecryptedHost returns connection options for a cached host", async () => {
    mockList.mockResolvedValue([
      {
        id: "h1",
        revision: 1,
        vault_id: "v1",
        created_at: "1970-01-01T00:00:01.000Z",
        updated_at: "1970-01-01T00:00:01.000Z",
        deleted_at: null,
        name: "prod",
        os: null,
        auth_type: "password",
        tags: "[]",
        color: null,
        group_id: null,
        key_id: null,
        sort_order: 0,
        data: "enc",
      },
    ]);
    await useHostStore.getState().fetchHosts("v1");
    mockDecrypt.mockResolvedValue({
      address: "a",
      keepaliveSecs: 45,
      forwardAgent: true,
      env: [{ name: "A", value: "b" }],
      startup: { snippetId: "s1" },
    });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(mockGet).not.toHaveBeenCalled();
    expect(host?.keepaliveSecs).toBe(45);
    expect(host?.forwardAgent).toBe(true);
    expect(host?.env).toEqual([{ name: "A", value: "b" }]);
    expect(host?.startup).toEqual({ snippetId: "s1" });
  });

  it("getDecryptedHost sanitizes junk connection options", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({
      address: "a",
      keepaliveSecs: "abc",
      forwardAgent: "yes",
      env: "x",
      startup: "tmux",
    });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(host?.keepaliveSecs).toBeNull();
    expect(host?.forwardAgent).toBeNull();
    expect(host?.env).toEqual([]);
    expect(host?.startup).toBeNull();
  });

  it("updateHost preserves unpatched encrypted fields", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
      deleted_at: null,
      name: "prod",
      group_id: null,
      key_id: null,
      sort_order: 0,
      data: "enc",
    });
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 22,
      username: "root",
      authType: "password",
      password: "pw",
      tags: [],
      color: "#64748b",
    });
    await useHostStore.getState().updateHost("h1", { name: "prod2" });
    const opts = mockUpsert.mock.calls[0][2] as {
      plaintext: string;
      recordType: string;
    };
    expect(JSON.parse(opts.plaintext)).toMatchObject({
      address: "1.2.3.4",
      password: "pw",
    });
    expect(opts.recordType).toBe("hosts");
  });

  it("updateHost writes forwardAgent into the encrypted payload only", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 22,
      username: "root",
      forwardAgent: true,
    });
    await useHostStore.getState().updateHost("h1", { forwardAgent: false });
    const plain = JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );
    expect(plain.forwardAgent).toBe(false);
    expect(mockUpsert.mock.calls[0][1]).not.toHaveProperty("forwardAgent");
  });

  it("updateHost with groupId null writes group_id null", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      group_id: "g1",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({});
    mockUpsert.mockResolvedValue({ data: "enc2" } as never);
    await useHostStore.getState().updateHost("h1", { groupId: null });
    expect(mockUpsert.mock.calls[0][1]).toMatchObject({ group_id: null });
  });

  it("updateHost reports whether the save succeeded", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({});
    mockUpsert.mockRejectedValueOnce(new Error("disk full"));
    const update = () =>
      useHostStore.getState().updateHost("h1", { name: "p2" });
    expect(await update()).toBe(false);
    expect(useHostStore.getState().error).toContain("disk full");
    mockUpsert.mockResolvedValueOnce({ data: "enc2" } as never);
    expect(await update()).toBe(true);
  });

  it("deleteHost tombstones and clears selection", async () => {
    useHostStore.setState({
      hosts: [
        {
          id: "h1",
          name: "x",
          address: "a",
          port: 22,
          tags: [],
          sortOrder: 0,
          createdAt: "",
          updatedAt: "",
        },
      ],
      selectedHost: {
        id: "h1",
        name: "x",
        address: "a",
        port: 22,
        tags: [],
        sortOrder: 0,
        createdAt: "",
        updatedAt: "",
      },
    });
    await useHostStore.getState().deleteHost("h1");
    expect(mockDelete).toHaveBeenCalledWith("hosts", "h1");
    expect(useHostStore.getState().hosts).toEqual([]);
    expect(useHostStore.getState().selectedHost).toBeNull();
  });

  it("getCredentialsForHost resolves key auth via keyStore", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
      deleted_at: null,
      name: "prod",
      auth_type: "key",
      key_id: "k1",
      sort_order: 0,
      data: "enc",
    });
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 22,
      username: "root",
      password: null,
    });
    const creds = await useHostStore.getState().getCredentialsForHost("h1");
    expect(creds.privateKey).toBe("PRIVATE");
  });

  it("getCredentialsForHost returns password auth creds", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
      deleted_at: null,
      name: "prod",
      auth_type: "password",
      key_id: null,
      sort_order: 0,
      data: "enc",
    });
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      port: 22,
      username: "root",
      password: "pw",
    });
    const creds = await useHostStore.getState().getCredentialsForHost("h1");
    expect(creds.password).toBe("pw");
    expect(creds.privateKey).toBe("");
  });

  it("fetchGroups decrypts {} payload into Group", async () => {
    mockList.mockResolvedValue([
      {
        id: "g1",
        revision: 1,
        vault_id: "v1",
        created_at: "1970-01-01T00:00:01.000Z",
        updated_at: "1970-01-01T00:00:01.000Z",
        deleted_at: null,
        name: "prod",
        sort_order: 0,
        data: "{}",
      },
    ]);
    mockDecrypt.mockResolvedValue({});
    await useHostStore.getState().fetchGroups("v1");
    expect(mockList).toHaveBeenCalledWith("groups", "v1");
    const group = useHostStore.getState().groups[0];
    expect(group.id).toBe("g1");
    expect(group.name).toBe("prod");
  });

  it("createGroup upserts with data encrypted '{}'", async () => {
    mockUpsert.mockResolvedValue({
      id: "new",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
      deleted_at: null,
      sort_order: 0,
      data: "{}",
    });
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore.getState().createGroup({ name: "prod" });
    expect(mockUpsert).toHaveBeenCalledWith(
      "groups",
      expect.objectContaining({ name: "prod", vault_id: "v1" }),
      { plaintext: "{}", recordType: "groups" },
    );
    expect(useHostStore.getState().groups.length).toBe(1);
  });

  const groupRow = {
    id: "g1",
    vault_id: "v1",
    name: "old",
    sort_order: 0,
    data: "enc",
  } as never;
  const plainOf = () =>
    JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );

  it("updateGroup writes patched encrypted fields over existing", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockResolvedValue({ username: "u", password: "p" });
    await useHostStore.getState().updateGroup("g1", { username: "z" });
    expect(plainOf()).toEqual({ username: "z", password: "p" });
  });

  it("updateGroup renames without decrypting, keeping the stored ciphertext", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockRejectedValue(new Error("bad key"));
    await useHostStore.getState().updateGroup("g1", { name: "new" });
    expect(mockDecrypt).not.toHaveBeenCalled();
    expect(mockUpsert).toHaveBeenCalledWith(
      "groups",
      expect.objectContaining({ name: "new", data: "enc" }),
      undefined,
    );
    expect(useHostStore.getState().error).toBeNull();
  });

  it("updateGroup keeps encrypted fields when a patch has none", async () => {
    mockGet.mockResolvedValue(groupRow);
    await useHostStore.getState().updateGroup("g1", { parentId: "p2" });
    const [, row, opts] = mockUpsert.mock.calls[0];
    expect(row).toMatchObject({ parent_id: "p2", data: "enc" });
    expect(opts).toBeUndefined();
  });

  it("updateGroup serializes overlapping updates for the same group", async () => {
    let stored = { username: "old" } as Record<string, unknown>;
    mockGet.mockResolvedValue(groupRow);
    let first = true;
    mockDecrypt.mockImplementation(async () => {
      const snapshot = { ...stored };
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 20));
      }
      return snapshot;
    });
    mockUpsert.mockImplementation((async (
      _t: string,
      _r: unknown,
      o?: { plaintext: string },
    ) => {
      if (o) stored = JSON.parse(o.plaintext);
      return {};
    }) as never);
    const { updateGroup } = useHostStore.getState();
    await Promise.all([
      updateGroup("g1", { username: "new" }),
      updateGroup("g1", { password: "p2" }),
    ]);
    expect(stored).toMatchObject({ username: "new", password: "p2" });
    expect(mockUpsert).toHaveBeenCalledTimes(2);
  });

  it("updateHost serializes overlapping updates for the same host", async () => {
    let stored = { address: "a", username: "old" } as Record<string, unknown>;
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "n",
      sort_order: 0,
      data: "enc",
    } as never);
    let first = true;
    mockDecrypt.mockImplementation(async () => {
      const snapshot = { ...stored };
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 20));
      }
      return snapshot;
    });
    mockUpsert.mockImplementation((async (
      _t: string,
      _r: unknown,
      o?: { plaintext: string },
    ) => {
      if (o) stored = JSON.parse(o.plaintext);
      return { data: "x" };
    }) as never);
    const { updateHost } = useHostStore.getState();
    await Promise.all([
      updateHost("h1", { username: "new" }),
      updateHost("h1", { port: 2222 }),
    ]);
    expect(stored).toMatchObject({ username: "new", port: 2222 });
  });

  it("createGroup stores credentials only in encrypted data", async () => {
    mockUpsert.mockResolvedValue({
      id: "new",
      vault_id: "v1",
      created_at: "1970-01-01T00:00:00.001Z",
      sort_order: 0,
    } as never);
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore
      .getState()
      .createGroup({ name: "prod", username: "u", password: "p" });
    expect(plainOf()).toEqual({ username: "u", password: "p" });
    await useHostStore.getState().createGroup({ name: "p2", port: 2222 });
    expect(
      JSON.parse(
        (mockUpsert.mock.calls[1][2] as { plaintext: string }).plaintext,
      ),
    ).toEqual({ port: 2222 });
    const cols = mockUpsert.mock.calls[0][1] as Record<string, unknown>;
    expect(cols.username).toBeUndefined();
    expect(cols.password).toBeUndefined();
  });

  it("groups read and write a proxy; junk reads as inherit", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockResolvedValue({ proxy: { id: "p1" } });
    expect(
      (await useHostStore.getState().getDecryptedGroup("g1"))?.proxy,
    ).toEqual({ id: "p1" });
    mockDecrypt.mockResolvedValue({ proxy: "p1" });
    expect(
      (await useHostStore.getState().getDecryptedGroup("g1"))?.proxy,
    ).toBeNull();
    mockDecrypt.mockResolvedValue({});
    await useHostStore.getState().updateGroup("g1", { proxy: { none: true } });
    expect(plainOf()).toEqual({ proxy: { none: true } });
  });

  it("groups read and write a jump chain", async () => {
    mockGet.mockResolvedValue(groupRow);
    // Non-string entries match no host, even a nested real id.
    mockDecrypt.mockResolvedValue({ jumpChain: ["b", 5, ["j"]] });
    expect(
      (await useHostStore.getState().getDecryptedGroup("g1"))?.jumpChain,
    ).toEqual(["b", "", ""]);
    mockDecrypt.mockResolvedValue({ jumpChain: ["b"] });
    await useHostStore.getState().updateGroup("g1", { jumpChain: [] });
    expect(plainOf()).toEqual({ jumpChain: [] });
  });

  it("getDecryptedGroup sanitizes junk", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockResolvedValue({
      authType: "inherit",
      env: "x",
      startup: "tmux",
      forwardAgent: "yes",
    });
    const g = await useHostStore.getState().getDecryptedGroup("g1");
    expect(g?.authType).toBeNull();
    expect(g?.env).toEqual([]);
    expect(g?.startup).toBeNull();
    expect(g?.forwardAgent).toBeNull();
  });

  it("keeps identityId as a string, else null", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockResolvedValue({ authType: "identity", identityId: "i1" });
    const g = await useHostStore.getState().getDecryptedGroup("g1");
    expect([g?.authType, g?.identityId]).toEqual(["identity", "i1"]);
    mockDecrypt.mockResolvedValue({ authType: "identity", identityId: 5 });
    expect(
      (await useHostStore.getState().getDecryptedGroup("g1"))?.identityId,
    ).toBeNull();
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "prod",
      sort_order: 0,
      auth_type: "identity",
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({ address: "a", identityId: "i1" });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect([host?.authType, host?.identityId]).toEqual(["identity", "i1"]);
    mockDecrypt.mockResolvedValue({ address: "a", identityId: ["x"] });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.identityId,
    ).toBeNull();
  });

  it("getDecryptedGroup keeps a valid port and nulls junk", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockResolvedValue({ port: 2222 });
    expect((await useHostStore.getState().getDecryptedGroup("g1"))?.port).toBe(
      2222,
    );
    for (const port of [0, 70000, 22.5, "22"]) {
      mockDecrypt.mockResolvedValue({ port });
      expect(
        (await useHostStore.getState().getDecryptedGroup("g1"))?.port,
      ).toBeNull();
    }
  });

  it("host decrypt keeps a missing port null", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "p",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({ address: "a", port: null });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(host?.port).toBeNull();
  });

  it("getDecryptedGroup keeps valid values", async () => {
    mockGet.mockResolvedValue(groupRow);
    mockDecrypt.mockResolvedValue({
      username: "u",
      authType: "both",
      keyId: "k",
      keepaliveSecs: 0,
      startup: { none: true },
      forwardAgent: false,
    });
    const g = await useHostStore.getState().getDecryptedGroup("g1");
    expect(g).toMatchObject({
      username: "u",
      authType: "both",
      keyId: "k",
      keepaliveSecs: 0,
      startup: { none: true },
      forwardAgent: false,
    });
  });

  it("host startup none marker and null forwardAgent survive decrypt", async () => {
    mockGet.mockResolvedValue({
      id: "h1",
      vault_id: "v1",
      name: "p",
      sort_order: 0,
      data: "enc",
    } as never);
    mockDecrypt.mockResolvedValue({ address: "a", startup: { none: true } });
    const host = await useHostStore.getState().getDecryptedHost("h1");
    expect(host?.startup).toEqual({ none: true });
    expect(host?.forwardAgent).toBeNull();
  });

  it("deleteGroup tombstones", async () => {
    useHostStore.setState({
      groups: [{ id: "g1", name: "x", sortOrder: 0, createdAt: "" }],
    });
    await useHostStore.getState().deleteGroup("g1");
    expect(mockDelete).toHaveBeenCalledWith("groups", "g1");
    expect(useHostStore.getState().groups).toEqual([]);
  });
});

describe("reorderHosts", () => {
  it("updates sort_order for all hosts from ordered ids", async () => {
    useHostStore.setState({
      hosts: [
        {
          id: "h1",
          name: "a",
          address: "1.1.1.1",
          port: 22,
          tags: [],
          sortOrder: 0,
          createdAt: "",
          updatedAt: "",
          vaultId: "v1",
          data: "enc1",
          authType: "password",
          username: "root",
        },
        {
          id: "h2",
          name: "b",
          address: "2.2.2.2",
          port: 22,
          tags: [],
          sortOrder: 5,
          createdAt: "",
          updatedAt: "",
          vaultId: "v1",
          data: "enc2",
          authType: "password",
          username: "root",
        },
      ],
    });
    await useHostStore.getState().reorderHosts(["h2", "h1"]);
    expect(useHostStore.getState().hosts[0]?.sortOrder).toBe(1);
    expect(useHostStore.getState().hosts[1]?.sortOrder).toBe(0);
  });
});

describe("post-save os probe", () => {
  it("createHost fires a background probe and persists the detected os", async () => {
    mockUpsert.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:01.000Z",
      deleted_at: null,
      name: "x",
      os: null,
      sort_order: 0,
      data: "enc",
      tags: "[]",
    });
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue({
      reachable: true,
      latency_ms: 12,
      os: "ubuntu",
    });
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore.getState().createHost({
      name: "x",
      address: "1.2.3.4",
      port: 22,
      username: "root",
      password: "pw",
    });
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("ping_host_saved", {
        hostId: "h1",
        detectOs: true,
      });
    });
    await vi.waitFor(() => {
      expect(useHostStore.getState().hosts[0]?.os).toBe("ubuntu");
    });
  });

  it("swallows probe failures without setting an error", async () => {
    mockUpsert.mockResolvedValue({
      id: "h2",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:01.000Z",
      deleted_at: null,
      name: "y",
      os: null,
      sort_order: 0,
      data: "enc",
      tags: "[]",
    });
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockRejectedValue(new Error("boom"));
    await useHostStore.getState().createHost({ name: "y", address: "9.9.9.9" });
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalled();
    });
    expect(useHostStore.getState().error).toBeNull();
  });

  it("createHost uses the given id and returns the host", async () => {
    mockUpsert.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:01.000Z",
      deleted_at: null,
      name: "x",
      os: null,
      sort_order: 0,
      data: "enc",
      tags: "[]",
    });
    useVaultStore.setState({ currentVaultId: "v1" });
    const result = await useHostStore
      .getState()
      .createHost({ id: "h1", name: "x", address: "1.2.3.4" });
    expect(mockUpsert).toHaveBeenCalledWith(
      "hosts",
      expect.objectContaining({ id: "h1" }),
      expect.anything(),
    );
    expect(result?.id).toBe("h1");
  });

  it("createHost skips the OS probe when probeOs is false", async () => {
    mockUpsert.mockResolvedValue({
      id: "h1",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:01.000Z",
      deleted_at: null,
      name: "x",
      os: null,
      sort_order: 0,
      data: "enc",
      tags: "[]",
    });
    const { invoke } = await import("@tauri-apps/api/core");
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore
      .getState()
      .createHost({ name: "x", address: "1.2.3.4" }, { probeOs: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(invoke).not.toHaveBeenCalledWith(
      "ping_host_saved",
      expect.anything(),
    );
  });

  it("createHost returns null when no vault is selected", async () => {
    useVaultStore.setState({ currentVaultId: null });
    const result = await useHostStore
      .getState()
      .createHost({ name: "x", address: "1.2.3.4" });
    expect(result).toBeNull();
    expect(useHostStore.getState().error).toBe("No vault selected");
  });

  it("updateHost fires a background probe with the host id", async () => {
    useHostStore.setState({
      hosts: [
        {
          id: "h3",
          name: "old",
          address: "1.2.3.4",
          port: 22,
          username: "root",
          groupId: null,
          tags: [],
          color: "#64748b",
          os: undefined,
          sortOrder: 0,
          createdAt: "1970-01-01T00:00:01.000Z",
          updatedAt: "1970-01-01T00:00:01.000Z",
          vaultId: "v1",
          authType: "password",
          data: "old-enc",
        },
      ],
    });
    mockGet.mockResolvedValue({
      id: "h3",
      revision: 1,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:01.000Z",
      deleted_at: null,
      name: "old",
      os: null,
      sort_order: 0,
      data: "old-enc",
      tags: "[]",
    });
    mockDecrypt.mockImplementation(async (data: string) => {
      if (data === "old-enc") {
        return {
          address: "1.2.3.4",
          port: 22,
          username: "root",
          password: "old-pw",
        };
      }
      return {
        address: "10.0.0.5",
        port: 22,
        username: "root",
        password: "new-pw",
      };
    });
    mockUpsert.mockResolvedValue({
      id: "h3",
      revision: 2,
      vault_id: "v1",
      created_at: "1970-01-01T00:00:01.000Z",
      updated_at: "1970-01-01T00:00:02.000Z",
      deleted_at: null,
      name: "old",
      os: null,
      sort_order: 0,
      data: "new-enc",
      tags: "[]",
    });
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue({
      reachable: true,
      latency_ms: 12,
      os: "debian",
    });
    await useHostStore
      .getState()
      .updateHost("h3", { address: "10.0.0.5", password: "new-pw" });
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("ping_host_saved", {
        hostId: "h3",
        detectOs: true,
      });
    });
    await vi.waitFor(() => {
      expect(useHostStore.getState().hosts[0]?.os).toBe("debian");
    });
  });
});

describe("telnet hosts", () => {
  const row = {
    id: "h1",
    revision: 1,
    vault_id: "v1",
    created_at: "1970-01-01T00:00:01.000Z",
    updated_at: "1970-01-01T00:00:01.000Z",
    deleted_at: null,
    name: "x",
    os: null,
    sort_order: 0,
    auth_type: "key",
    key_id: "k1",
    data: "enc",
    tags: "[]",
  };
  const savedPlain = () =>
    JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );

  it("updateHost to telnet drops SSH-only fields", async () => {
    mockGet.mockResolvedValue(row as never);
    mockUpsert.mockResolvedValue(row as never);
    mockDecrypt.mockResolvedValue({
      address: "1.2.3.4",
      username: "root",
      privateKey: "PRIVATE",
      passphrase: "pp",
      identityId: "i1",
      jumpChain: ["j1"],
      jumpHostId: "j0",
      proxy: { id: "p1" },
      keepaliveSecs: 30,
      forwardAgent: true,
      env: [{ name: "LANG", value: "C" }],
      startup: { command: "ls" },
    });
    await useHostStore
      .getState()
      .updateHost("h1", { protocol: "telnet", password: "pw" });
    const plain = savedPlain();
    expect(plain.protocol).toBe("telnet");
    for (const k of [
      "privateKey",
      "passphrase",
      "identityId",
      "jumpChain",
      "jumpHostId",
      "proxy",
      "keepaliveSecs",
      "forwardAgent",
      "env",
      "startup",
    ])
      expect(plain).not.toHaveProperty(k);
    const saved = mockUpsert.mock.calls[0][1] as {
      key_id: unknown;
      auth_type: string;
    };
    expect(saved.key_id).toBeNull();
    expect(saved.auth_type).toBe("password");
  });

  it("no OS probe for telnet", async () => {
    mockUpsert.mockResolvedValue(row as never);
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore
      .getState()
      .createHost({ name: "x", address: "1.2.3.4", protocol: "telnet" });
    await new Promise((r) => setTimeout(r, 0));
    expect(invoke).not.toHaveBeenCalledWith(
      "ping_host_saved",
      expect.anything(),
    );
    expect(savedPlain().protocol).toBe("telnet");
    expect(savedPlain()).not.toHaveProperty("jumpChain");
    // No username means nothing to auto-fill, not "root".
    expect(savedPlain().username).toBe("");
  });

  it("no OS probe after saving a telnet host", async () => {
    mockGet.mockResolvedValue(row as never);
    mockUpsert.mockResolvedValue(row as never);
    mockDecrypt.mockResolvedValue({ address: "1.2.3.4", protocol: "telnet" });
    await useHostStore.getState().updateHost("h1", { name: "y" });
    await new Promise((r) => setTimeout(r, 0));
    expect(invoke).not.toHaveBeenCalledWith(
      "ping_host_saved",
      expect.anything(),
    );
  });

  it("saving a host as telnet drops its old SSH ping result", async () => {
    const { useHostPingStore } = await import("./hostPingStore");
    useHostPingStore.setState({ pings: { h1: { status: "reachable" } } });
    mockGet.mockResolvedValue(row as never);
    mockUpsert.mockResolvedValue(row as never);
    mockDecrypt.mockResolvedValue({ address: "1.2.3.4" });
    await useHostStore.getState().updateHost("h1", { protocol: "telnet" });
    await vi.waitFor(() =>
      expect(useHostPingStore.getState().pings.h1).toBeUndefined(),
    );
  });

  it("fetchHosts lists hosts before their protocol and jump chain load", async () => {
    let resolve: (v: unknown) => void = () => {};
    mockList.mockResolvedValue([row] as never);
    mockDecrypt.mockReturnValue(new Promise((r) => (resolve = r)));
    await useHostStore.getState().fetchHosts("v1");
    expect(useHostStore.getState().hosts[0].protocol).toBeUndefined();
    resolve({ protocol: "telnet", jumpChain: ["j1"], password: "secret" });
    await vi.waitFor(() =>
      expect(useHostStore.getState().hosts[0].protocol).toBe("telnet"),
    );
    const host = useHostStore.getState().hosts[0];
    expect(host.jumpChain).toEqual(["j1"]);
    expect(host.password).toBeUndefined();
  });

  it("getDecryptedHost reads protocol, junk is SSH", async () => {
    mockGet.mockResolvedValue(row as never);
    mockDecrypt.mockResolvedValue({ address: "a", protocol: "telnet" });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.protocol,
    ).toBe("telnet");
    mockDecrypt.mockResolvedValue({ address: "a", protocol: 7 });
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.protocol,
    ).toBe("ssh");
  });
});

describe("serial hosts", () => {
  const row = {
    id: "h1",
    revision: 1,
    vault_id: "v1",
    created_at: "1970-01-01T00:00:01.000Z",
    updated_at: "1970-01-01T00:00:01.000Z",
    deleted_at: null,
    name: "console",
    os: null,
    sort_order: 0,
    data: "enc",
    tags: "[]",
  };
  const SERIAL = {
    path: "/dev/ttyUSB0",
    baud: 115200,
    dataBits: 8 as const,
    parity: "none" as const,
    stopBits: 1 as const,
    flow: "none" as const,
  };

  it("createHost stores serial settings in the payload", async () => {
    mockUpsert.mockResolvedValue(row as never);
    useVaultStore.setState({ currentVaultId: "v1" });
    await useHostStore.getState().createHost({
      name: "console",
      address: "/dev/ttyUSB0",
      protocol: "serial",
      serial: SERIAL,
    });
    const plain = JSON.parse(
      (mockUpsert.mock.calls[0][2] as { plaintext: string }).plaintext,
    );
    expect(plain).toMatchObject({
      protocol: "serial",
      address: "/dev/ttyUSB0",
      serial: SERIAL,
    });
  });

  it("the list and decrypted hosts carry serial settings", async () => {
    mockList.mockResolvedValue([row] as never);
    mockDecrypt.mockResolvedValue({
      address: "/dev/ttyUSB0",
      protocol: "serial",
      serial: SERIAL,
    });
    await useHostStore.getState().fetchHosts("v1");
    await vi.waitFor(() =>
      expect(useHostStore.getState().hosts[0].serial).toEqual(SERIAL),
    );
    mockGet.mockResolvedValue(row as never);
    expect(
      (await useHostStore.getState().getDecryptedHost("h1"))?.serial,
    ).toEqual(SERIAL);
  });
});
