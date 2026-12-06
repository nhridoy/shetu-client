import { describe, expect, it, vi } from "vitest";
import {
  type ImportDeps,
  type ImportedHost,
  type ImportKey,
  type ImportPreview,
  planImport,
  proxyNames,
  runImport,
} from "./hostImport";

const key = (over: Partial<ImportKey> = {}): ImportKey => ({
  path: "/k/id",
  fileName: "id",
  status: "ready",
  fingerprint: null,
  keyType: "ed25519",
  ...over,
});

const host = (
  name: string,
  over: Partial<ImportedHost> = {},
): ImportedHost => ({
  id: name,
  name,
  hostname: `${name}.example.com`,
  user: "me",
  port: 22,
  jump: null,
  key: null,
  folder: [],
  tags: [],
  ...over,
});

const preview = (
  hosts: ImportedHost[],
  source = "ssh_config",
): ImportPreview => ({ source, origin: "test", hosts, skipped: [] });

/** Existing host names all sit in the dialog's group, "g1". */
const planSshImport = (p: ImportPreview, names: string[]) =>
  planImport(p, {
    rootGroupId: "g1",
    groups: [],
    hosts: names.map((name) => ({ name, groupId: "g1" })),
  });
const runSshImport = runImport;

function makeDeps(over: Partial<ImportDeps> = {}) {
  let n = 0;
  const createHost = vi.fn(async (h: Record<string, unknown>) => h as never);
  const importKey = vi.fn(async (_k: Record<string, unknown>) => {});
  const deps: ImportDeps = {
    groupId: "g1",
    source: "ssh_config",
    existingKeys: [],
    existingHosts: [],
    groups: [],
    createGroup: vi.fn(async (g: { name: string }) => ({
      id: `grp-${g.name}`,
    })),
    convertPpk: vi.fn(async (t: string) => `converted:${t}`),
    readKey: vi.fn(async (p: string) => `pem:${p}`),
    importKey,
    createHost,
    newId: () => `id${++n}`,
    setKeyCertificate: vi.fn(async (): Promise<string | null> => null),
    createProxy: vi.fn(async (p: { name: string }) => ({
      id: `proxy-${p.name}`,
    })),
    ...over,
  };
  return { deps, createHost, importKey };
}

describe("planSshImport", () => {
  it("marks_existing_hosts", () => {
    const rows = planSshImport(preview([host("Web"), host("db")]), ["web"]);
    expect(rows.map((r) => r.existing)).toEqual([true, false]);
  });

  it("single_hop_jump_linked", () => {
    const rows = planSshImport(
      preview([
        host("a", { jump: "b" }),
        host("b"),
        host("c", { jump: "fixed" }),
      ]),
      ["Fixed"],
    );
    expect(rows[0].jumpChainAliases).toEqual(["b"]);
    expect(rows[2].jumpChainAliases).toEqual(["fixed"]);
  });

  it("proxy_jump_chain_imports_in_order", () => {
    const rows = planSshImport(
      preview([host("web", { jump: "a, b" }), host("a"), host("b")]),
      [],
    );
    expect(rows[0].jumpChainAliases).toEqual(["a", "b"]);
    expect(rows[0].jumpNote).toBeUndefined();
  });

  it("nested_proxy_jumps_flatten", () => {
    const rows = planSshImport(
      preview([
        host("a", { jump: "x" }),
        host("web", { jump: "a,b" }),
        host("b"),
        host("x"),
      ]),
      [],
    );
    expect(rows[1].jumpChainAliases).toEqual(["x", "a", "b"]);
  });

  it("a_jump_loop_is_noted", () => {
    const rows = planSshImport(
      preview([host("a", { jump: "b" }), host("b", { jump: "a" })]),
      [],
    );
    expect(rows[0].jumpChainAliases).toBeNull();
    expect(rows[0].jumpNote).toBe(
      "Jump hosts loop back on themselves; imported without a jump host",
    );
  });

  it("more_than_eight_hops_is_noted", () => {
    const hops = Array.from({ length: 9 }, (_, i) => host(`j${i}`));
    const rows = planSshImport(
      preview([
        host("web", { jump: hops.map((h) => h.name).join(",") }),
        ...hops,
      ]),
      [],
    );
    expect(rows[0].jumpChainAliases).toBeNull();
    expect(rows[0].jumpNote).toBe(
      "More than 8 jump hosts; imported without a jump host",
    );
  });

  it("a_missing_hop_is_noted", () => {
    const rows = planSshImport(
      preview([host("web", { jump: "a,zz" }), host("a")]),
      [],
    );
    expect(rows[0].jumpChainAliases).toBeNull();
    expect(rows[0].jumpNote).toBe("Jump host zz isn't in your config or Shetu");
  });

  it("an_ambiguous_shetu_hop_is_noted", () => {
    const rows = planSshImport(preview([host("web", { jump: "fixed" })]), [
      "fixed",
      "Fixed",
    ]);
    expect(rows[0].jumpChainAliases).toBeNull();
    expect(rows[0].jumpNote).toBe(
      "Jump host fixed matches more than one host in Shetu; imported without a jump host",
    );
  });

  it("proxy_jump_none_means_no_jump_host", () => {
    const rows = planSshImport(preview([host("web", { jump: "none" })]), []);
    expect(rows[0].jumpChainAliases).toEqual([]);
    expect(rows[0].jumpNote).toBeUndefined();
  });

  it("deeply_nested_first_hops_stop_at_the_limit", () => {
    const n = 2000;
    const hosts = Array.from({ length: n }, (_, i) =>
      host(`h${i}`, { jump: i + 1 < n ? `h${i + 1}` : null }),
    );
    const rows = planSshImport(preview(hosts), []);
    expect(rows[0].jumpNote).toBe(
      "More than 8 jump hosts; imported without a jump host",
    );
    expect(rows[n - 9].jumpChainAliases).toHaveLength(8);
  });

  it("hops_already_in_shetu_are_used", () => {
    const rows = planSshImport(
      preview([host("web", { jump: "fixed,a" }), host("a")]),
      ["Fixed"],
    );
    expect(rows[0].jumpChainAliases).toEqual(["fixed", "a"]);
  });

  it("a_telnet_host_is_never_a_jump_host", () => {
    const rows = planImport(preview([host("A", { jump: "router" })]), {
      rootGroupId: "g1",
      groups: [],
      hosts: [{ name: "router", groupId: "g1", protocol: "telnet" }],
    });
    expect(rows[0].jumpChainAliases).toBeNull();
    expect(rows[0].jumpNote).toBe(
      "Jump host router isn't an SSH host; imported without a jump host",
    );
  });

  it("existing_telnet_host_isnt_linked_as_jump_host", async () => {
    const { deps, createHost } = makeDeps({
      existingHosts: [{ id: "t1", name: "router", protocol: "telnet" }],
    });
    const rows = planSshImport(preview([host("a", { jump: "router" })]), [
      "router",
    ]);
    await runSshImport(rows, {}, deps);
    expect(createHost.mock.calls[0]?.[0]?.jumpChain ?? []).not.toContain("t1");
  });

  it("unknown_jump_target_noted", () => {
    const rows = planSshImport(preview([host("A", { jump: "zzz" })]), []);
    expect(rows[0].jumpChainAliases).toBeNull();
    expect(rows[0].jumpNote).toBe(
      "Jump host zzz isn't in your config or Shetu",
    );
  });

  it("notes_missing_and_unreadable_keys", () => {
    const rows = planSshImport(
      preview([
        host("a", { key: key({ status: "missing" }) }),
        host("b", { key: key({ status: "unreadable" }) }),
      ]),
      [],
    );
    expect(rows[0].keyNote).toBe("Key file not found; imported without a key");
    expect(rows[1].keyNote).toBe(
      "Key file couldn't be read; imported without a key",
    );
  });
});

describe("runSshImport", () => {
  it("same_key_file_imported_once", async () => {
    const { deps, createHost, importKey } = makeDeps();
    const rows = planSshImport(
      preview([host("a", { key: key() }), host("b", { key: key() })]),
      [],
    );
    const s = await runSshImport(rows, {}, deps);
    expect(importKey).toHaveBeenCalledTimes(1);
    const [a, b] = createHost.mock.calls.map((c) => c[0]);
    expect(a.keyId).toBeDefined();
    expect(a.keyId).toBe(b.keyId);
    expect(a.authType).toBe("key");
    expect(s).toEqual({ hostsImported: 2, keysImported: 1, problems: [] });
  });

  it("reuses_existing_key_by_fingerprint", async () => {
    const { deps, createHost, importKey } = makeDeps({
      existingKeys: [{ id: "k9", fingerprint: "SHA256:x" }],
    });
    const rows = planSshImport(
      preview([host("a", { key: key({ fingerprint: "SHA256:x" }) })]),
      [],
    );
    const s = await runSshImport(rows, {}, deps);
    expect(importKey).not.toHaveBeenCalled();
    expect(createHost.mock.calls[0][0].keyId).toBe("k9");
    expect(s.keysImported).toBe(0);
  });

  it("wrong_passphrase_does_not_abort", async () => {
    const importKey = vi.fn(async () => {
      throw new Error("bad passphrase");
    });
    const { deps, createHost } = makeDeps({ importKey });
    const rows = planSshImport(
      preview([host("a", { key: key({ status: "encrypted" }) }), host("b")]),
      [],
    );
    const s = await runSshImport(rows, { "/k/id": "nope" }, deps);
    expect(s.problems).toEqual([{ alias: "a", message: "bad passphrase" }]);
    expect(createHost.mock.calls[0][0].authType).toBe("password");
    expect(createHost).toHaveBeenCalledTimes(2);
    expect(s.hostsImported).toBe(2);
  });

  it("skips_encrypted_key_without_passphrase", async () => {
    const { deps, createHost, importKey } = makeDeps();
    const rows = planSshImport(
      preview([host("a", { key: key({ status: "encrypted" }) })]),
      [],
    );
    const s = await runSshImport(rows, {}, deps);
    expect(importKey).not.toHaveBeenCalled();
    expect(s.problems).toEqual([
      { alias: "a", message: "No passphrase given; imported without a key" },
    ]);
    expect(createHost.mock.calls[0][0].authType).toBe("password");
  });

  it("jump_host_id_points_to_row_or_existing", async () => {
    const { deps, createHost } = makeDeps({
      existingHosts: [{ id: "h7", name: "Fixed", groupId: "g1" }],
    });
    const rows = planSshImport(
      preview([
        host("a", { jump: "b" }),
        host("b"),
        host("c", { jump: "fixed" }),
        host("fixed"),
      ]),
      ["Fixed"],
    );
    await runSshImport(rows, {}, deps);
    const calls = createHost.mock.calls.map((c) => c[0]);
    expect(calls).toHaveLength(3);
    const by = (n: string) => calls.find((c) => c.name === n);
    expect(by("a")?.jumpChain).toEqual([by("b")?.id]);
    expect(by("c")?.jumpChain).toEqual(["h7"]);
  });

  it("defaults_user_to_root", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(preview([host("a", { user: null })]), []);
    await runSshImport(rows, {}, deps);
    expect(createHost.mock.calls[0][0]).toMatchObject({
      name: "a",
      address: "a.example.com",
      port: 22,
      username: "root",
      groupId: "g1",
    });
  });

  it("reports_failed_host_creation", async () => {
    const { deps } = makeDeps({ createHost: vi.fn(async () => null) });
    const rows = planSshImport(preview([host("a")]), []);
    const s = await runSshImport(rows, {}, deps);
    expect(s.hostsImported).toBe(0);
    expect(s.problems).toEqual([
      { alias: "a", message: "Couldn't create host" },
    ]);
  });
  it("create_host_throw_is_reported_and_import_continues", async () => {
    const createHost = vi.fn(async (h: Record<string, unknown>) => {
      if (h.name === "a") throw new Error("db locked");
      return h as never;
    });
    const { deps } = makeDeps({ createHost });
    const rows = planSshImport(preview([host("a"), host("b")]), []);
    const s = await runSshImport(rows, {}, deps);
    expect(s.hostsImported).toBe(1);
    expect(s.problems).toEqual([{ alias: "a", message: "db locked" }]);
  });

  it("jump_target_creation_failed_drops_link", async () => {
    const createHost = vi.fn(async (h: Record<string, unknown>) =>
      h.name === "b" ? null : (h as never),
    );
    const { deps } = makeDeps({ createHost });
    const rows = planSshImport(
      preview([host("a", { jump: "b" }), host("b")]),
      [],
    );
    const s = await runSshImport(rows, {}, deps);
    // Without its jump host it would connect directly (or through a group's proxy): skipped.
    expect(createHost.mock.calls.map((c) => c[0].name)).not.toContain("a");
    expect(s.problems).toContainEqual({
      alias: "a",
      message: "Jump host b couldn't be imported; host not imported",
    });
    expect(s.hostsImported).toBe(0);
  });

  it("notes_and_skipped_rows_reach_problems", async () => {
    const { deps } = makeDeps({
      existingHosts: [{ id: "e1", name: "old", groupId: "g1" }],
    });
    const rows = planSshImport(
      preview([
        host("nokey", { key: key({ status: "missing" }) }),
        host("chain", { jump: "x,y" }),
        host("old"),
      ]),
      ["old"],
    );
    const s = await runSshImport(rows, {}, deps);
    expect(s.problems).toEqual(
      expect.arrayContaining([
        {
          alias: "nokey",
          message: "Key file not found; imported without a key",
        },
        {
          alias: "chain",
          message: "Jump host x isn't in your config or Shetu",
        },
        { alias: "old", message: "Already in Shetu; skipped" },
      ]),
    );
    expect(s.problems).toHaveLength(3);
  });

  it("jump_target_defined_later_in_config_still_links", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(
      preview([host("a", { jump: "b" }), host("b")]),
      [],
    );
    await runSshImport(rows, {}, deps);
    const calls = createHost.mock.calls.map((c) => c[0]);
    expect(calls[0].name).toBe("b");
    expect(calls[1].jumpChain).toEqual([calls[0].id]);
  });

  it("a_refused_chain_saves_no_jump_host_and_none_is_kept", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(
      preview([
        host("web", { jump: "zz" }),
        host("db", { jump: "none" }),
        host("plain"),
      ]),
      [],
    );
    await runSshImport(rows, {}, deps);
    const by = (n: string) =>
      createHost.mock.calls.map((c) => c[0]).find((c) => c.name === n);
    expect(by("web")?.jumpChain).toEqual([]);
    expect(by("db")?.jumpChain).toEqual([]);
    expect(by("plain")?.jumpChain).toBeUndefined();
  });

  it("chains_are_created_after_every_hop", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(
      preview([
        host("web", { jump: "a,b" }),
        host("a", { jump: "x" }),
        host("b"),
        host("x"),
      ]),
      [],
    );
    await runSshImport(rows, {}, deps);
    const calls = createHost.mock.calls.map((c) => c[0]);
    const at = (n: string) => calls.findIndex((c) => c.name === n);
    expect(at("web")).toBeGreaterThan(Math.max(at("a"), at("b"), at("x")));
    expect(at("a")).toBeGreaterThan(at("x"));
    const id = (n: string) => calls[at(n)].id;
    expect(calls[at("web")].jumpChain).toEqual([id("x"), id("a"), id("b")]);
    expect(calls[at("a")].jumpChain).toEqual([id("x")]);
  });
});

describe("folders, groups and other sources", () => {
  const ctx = (
    groups: { id: string; name: string; parentId: string | null }[],
    hosts: { name: string; groupId: string | null }[] = [],
  ) => ({ rootGroupId: null, groups, hosts });

  it("folders_become_nested_groups_and_are_reused", async () => {
    const groups = [{ id: "p1", name: "prod", parentId: null }];
    const rows = planImport(
      preview(
        [
          host("web", { folder: ["Prod", "Web"] }),
          host("api", { folder: ["Prod", "Web"] }),
        ],
        "winscp",
      ),
      ctx(groups),
    );
    const createGroup = vi.fn(
      async (g: { name: string; parentId: string | null }) => ({
        id: `new-${g.name}`,
      }),
    );
    const { deps, createHost } = makeDeps({
      groupId: null,
      groups,
      createGroup,
    });
    await runImport(rows, {}, { ...deps, source: "winscp" });
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(createGroup).toHaveBeenCalledWith({ name: "Web", parentId: "p1" });
    expect(createHost.mock.calls.map((c) => c[0].groupId)).toEqual([
      "new-Web",
      "new-Web",
    ]);
  });

  it("same_name_folders_under_different_parents_stay_apart", async () => {
    const rows = planImport(
      preview(
        [
          host("a", { folder: ["A", "Web"] }),
          host("b", { folder: ["B", "Web"] }),
        ],
        "winscp",
      ),
      ctx([]),
    );
    let n = 0;
    const createGroup = vi.fn(async () => ({ id: `g${++n}` }));
    const { deps, createHost } = makeDeps({ groupId: null, createGroup });
    await runImport(rows, {}, { ...deps, source: "winscp" });
    expect(createGroup).toHaveBeenCalledTimes(4);
    const [a, b] = createHost.mock.calls.map((c) => c[0].groupId);
    expect(a).not.toBe(b);
  });

  it("duplicate_only_within_target_group", () => {
    const groups = [{ id: "p1", name: "Prod", parentId: null }];
    const rows = planImport(
      preview(
        [
          host("web", { folder: ["Prod"] }),
          host("web2", { folder: ["New"] }),
          host("db"),
        ],
        "winscp",
      ),
      ctx(groups, [
        { name: "web", groupId: null },
        { name: "web2", groupId: null },
        { name: "db", groupId: null },
      ]),
    );
    expect(rows.map((r) => [r.alias, r.existing])).toEqual([
      ["web", false],
      ["web2", false],
      ["db", true],
    ]);
    expect(rows[0].folder).toEqual(["Prod"]);
  });

  it("ppk_key_is_converted_before_import", async () => {
    const readKey = vi.fn(
      async () => "PuTTY-User-Key-File-3: ssh-ed25519\n...",
    );
    const { deps, importKey } = makeDeps({ readKey });
    const rows = planImport(
      preview(
        [host("a", { key: key({ status: "encrypted", path: "/k/a.ppk" }) })],
        "putty",
      ),
      ctx([]),
    );
    await runImport(rows, { "/k/a.ppk": "pw" }, { ...deps, source: "putty" });
    expect(deps.convertPpk).toHaveBeenCalledWith(
      "PuTTY-User-Key-File-3: ssh-ed25519\n...",
      "pw",
    );
    expect(importKey.mock.calls[0][0]).toMatchObject({
      encryptedPrivateKey: "converted:PuTTY-User-Key-File-3: ssh-ed25519\n...",
      passphrase: "pw",
    });
  });

  it("missing_user_left_empty_except_ssh_config", async () => {
    const rows = planImport(
      preview([host("a", { user: null })], "putty"),
      ctx([]),
    );
    const { deps, createHost } = makeDeps({ groupId: null });
    await runImport(rows, {}, { ...deps, source: "putty" });
    // Empty, not missing: the store would default a missing username to root.
    expect(createHost.mock.calls[0][0].username).toBe("");
  });

  it("tags_pass_through", async () => {
    const rows = planImport(
      preview([host("a", { tags: ["x", "y"] })], "termius_csv"),
      ctx([]),
    );
    const { deps, createHost } = makeDeps({ groupId: null });
    await runImport(rows, {}, { ...deps, source: "termius_csv" });
    expect(createHost.mock.calls[0][0].tags).toEqual(["x", "y"]);
  });

  it("jump_links_by_row_id", async () => {
    const rows = planImport(
      preview(
        [
          host("inner", { id: "p/inner", jump: "p/bastion" }),
          host("bastion", { id: "p/bastion" }),
        ],
        "tabby",
      ),
      ctx([]),
    );
    expect(rows[0].jumpChainAliases).toEqual(["p/bastion"]);
    const { deps, createHost } = makeDeps({ groupId: null });
    await runImport(rows, {}, { ...deps, source: "tabby" });
    const calls = createHost.mock.calls.map((c) => c[0]);
    expect(calls.find((c) => c.name === "inner")?.jumpChain).toEqual([
      calls.find((c) => c.name === "bastion")?.id,
    ]);
  });

  it("failed_group_creation_lands_in_nearest_parent", async () => {
    const rows = planImport(
      preview([host("a", { folder: ["X"] })], "winscp"),
      ctx([]),
    );
    const { deps, createHost } = makeDeps({
      groupId: "root",
      createGroup: vi.fn(async () => null),
    });
    const s = await runImport(rows, {}, { ...deps, source: "winscp" });
    expect(createHost.mock.calls[0][0].groupId).toBe("root");
    expect(s.problems).toContainEqual({
      alias: "a",
      message: "Couldn't create group X; imported one level up",
    });
  });

  it("ppk_error_codes_read_as_text", async () => {
    const readKey = vi.fn(async () => "PuTTY-User-Key-File-3: ssh-ed25519");
    const convertPpk = vi.fn(async () => {
      throw "PPK_BAD_PASSPHRASE";
    });
    const { deps } = makeDeps({ readKey, convertPpk });
    const rows = planImport(
      preview(
        [host("a", { key: key({ status: "encrypted", path: "/k/a.ppk" }) })],
        "putty",
      ),
      ctx([]),
    );
    const s = await runImport(
      rows,
      { "/k/a.ppk": "nope" },
      { ...deps, source: "putty" },
    );
    expect(s.problems).toContainEqual({
      alias: "a",
      message: "Wrong passphrase; imported without a key",
    });
  });
});

describe("proxy commands", () => {
  const cf = "cloudflared access ssh --hostname %h";

  it("proxy_commands_become_saved_proxies", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(
      preview([
        host("a", { proxyCommand: cf }),
        host("b", { proxyCommand: cf }),
        host("plain"),
      ]),
      [],
    );
    await runSshImport(rows, {}, deps);
    expect(deps.createProxy).toHaveBeenCalledTimes(1);
    expect(deps.createProxy).toHaveBeenCalledWith({
      name: "cloudflared",
      command: cf,
    });
    const by = (n: string) =>
      createHost.mock.calls.map((c) => c[0]).find((c) => c.name === n);
    expect(by("a")?.proxy).toEqual({ id: "proxy-cloudflared" });
    expect(by("b")?.proxy).toEqual({ id: "proxy-cloudflared" });
    expect(by("plain")?.proxy).toBeUndefined();
  });

  it("proxy_command_none_means_no_proxy", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(
      preview([host("a", { proxyCommand: "none" })]),
      [],
    );
    await runSshImport(rows, {}, deps);
    expect(deps.createProxy).not.toHaveBeenCalled();
    expect(createHost.mock.calls[0][0].proxy).toEqual({ none: true });
  });

  it("a host whose proxy can't be saved is not imported", async () => {
    // It would otherwise connect directly, bypassing the proxy it needs.
    const { deps, createHost } = makeDeps({
      createProxy: vi.fn(async () => null),
    });
    const rows = planSshImport(
      preview([host("a", { proxyCommand: cf }), host("plain")]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(createHost.mock.calls.map((c) => c[0].name)).toEqual(["plain"]);
    expect(summary.problems).toContainEqual({
      alias: "a",
      message: "Couldn't save proxy cloudflared; host not imported",
    });
  });

  it("ProxyCommand NONE in any case means no proxy", async () => {
    const { deps, createHost } = makeDeps();
    const rows = planSshImport(
      preview([host("a", { proxyCommand: "NONE" })]),
      [],
    );
    await runSshImport(rows, {}, deps);
    expect(deps.createProxy).not.toHaveBeenCalled();
    expect(createHost.mock.calls[0][0].proxy).toEqual({ none: true });
  });

  it("names never carry leading environment assignments", () => {
    const names = proxyNames([
      "SSHPASS=hunter2 sshpass -e ssh -W %h:%p bastion",
      'SSHPASS="top secret" sshpass -e ssh -W %h:%p bastion',
      "SSHPASS=top\\ secret sshpass",
    ]);
    // Any command that starts with an assignment gets a neutral name.
    expect([...names.values()]).toEqual(["proxy", "proxy 2", "proxy 3"]);
  });

  it("dependents of a host whose proxy couldn't be saved are skipped too", async () => {
    const { deps, createHost } = makeDeps({
      createProxy: vi.fn(async () => null),
    });
    const rows = planSshImport(
      preview([
        host("inner", { jump: "edge" }),
        host("edge", { proxyCommand: cf }),
      ]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(createHost).not.toHaveBeenCalled();
    expect(summary.problems).toContainEqual({
      alias: "inner",
      message: "Jump host edge couldn't be imported; host not imported",
    });
  });

  it("same_first_word_gets_a_number", () => {
    const names = proxyNames([
      "/usr/local/bin/cloudflared access ssh --hostname %h",
      "cloudflared access tcp --hostname %h",
      "/usr/local/bin/cloudflared access ssh --hostname %h",
      '"C:\\Program Files\\nc.exe" %h %p',
    ]);
    expect([...names.values()]).toEqual([
      "cloudflared",
      "cloudflared 2",
      "nc.exe",
    ]);
  });
});

describe("certificates", () => {
  const CERT = "ssh-ed25519-cert-v01@openssh.com AAAA me";
  const withCert = (path: string, certificate: string, over = {}) =>
    key({
      path,
      fileName: path,
      fingerprint: `SHA256:${path}`,
      certificate,
      ...over,
    });

  it("certificate_is_attached_to_the_new_key", async () => {
    const { deps, importKey } = makeDeps();
    const rows = planSshImport(
      preview([host("a", { key: withCert("/k/a", CERT) })]),
      [],
    );
    await runSshImport(rows, {}, deps);
    const keyId = (importKey.mock.calls[0][0] as { id: string }).id;
    expect(deps.setKeyCertificate).toHaveBeenCalledWith(keyId, CERT);
  });

  it("existing_key_keeps_its_certificate", async () => {
    const { deps } = makeDeps({
      existingKeys: [{ id: "k7", fingerprint: "SHA256:/k/a" }],
      // Rust checks for an existing certificate in the same write.
      setKeyCertificate: vi.fn(
        async () => "Key already has another certificate",
      ),
    });
    const rows = planSshImport(
      preview([host("a", { key: withCert("/k/a", CERT) })]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(summary.problems).toContainEqual({
      alias: "a",
      message: "Key already has another certificate; kept it",
    });
  });

  it("an existing key without one gets it", async () => {
    const { deps } = makeDeps({
      existingKeys: [{ id: "k7", fingerprint: "SHA256:/k/a" }],
    });
    const rows = planSshImport(
      preview([host("a", { key: withCert("/k/a", CERT) })]),
      [],
    );
    await runSshImport(rows, {}, deps);
    expect(deps.setKeyCertificate).toHaveBeenCalledWith("k7", CERT);
  });

  it("second_certificate_for_a_key_is_noted", async () => {
    const { deps } = makeDeps({
      existingKeys: [{ id: "k7", fingerprint: "SHA256:/k/a" }],
    });
    const rows = planSshImport(
      preview([
        host("a", { key: withCert("/k/a", CERT) }),
        host("b", {
          key: withCert("/k/a", "ssh-ed25519-cert-v01@openssh.com CCCC b"),
        }),
      ]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(deps.setKeyCertificate).toHaveBeenCalledTimes(1);
    expect(summary.problems).toContainEqual({
      alias: "b",
      message: "Another certificate for this key was already imported",
    });
  });

  it("a refused certificate doesn't block the next one for the key", async () => {
    const { deps } = makeDeps({
      existingKeys: [{ id: "k7", fingerprint: "SHA256:/k/a" }],
      setKeyCertificate: vi
        .fn()
        .mockResolvedValueOnce("This certificate is for a different key")
        .mockResolvedValueOnce(null),
    });
    const good = "ssh-ed25519-cert-v01@openssh.com CCCC b";
    const rows = planSshImport(
      preview([
        host("a", { key: withCert("/k/a", CERT) }),
        host("b", { key: withCert("/k/a", good) }),
      ]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(deps.setKeyCertificate).toHaveBeenLastCalledWith("k7", good);
    expect(summary.problems).not.toContainEqual({
      alias: "b",
      message: "Another certificate for this key was already imported",
    });
  });

  it("the key's own certificate is still a no-op after a refused one", async () => {
    const stored = "ssh-ed25519-cert-v01@openssh.com SSSS stored";
    const { deps } = makeDeps({
      existingKeys: [{ id: "k7", fingerprint: "SHA256:/k/a" }],
      setKeyCertificate: vi.fn(async (_id: string, cert: string) =>
        cert === stored ? null : "Key already has another certificate",
      ),
    });
    const rows = planSshImport(
      preview([
        host("a", { key: withCert("/k/a", CERT) }),
        host("b", { key: withCert("/k/a", stored) }),
      ]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(summary.problems).toContainEqual({
      alias: "a",
      message: "Key already has another certificate; kept it",
    });
    expect(summary.problems.filter((p) => p.alias === "b")).toEqual([]);
    expect(deps.setKeyCertificate).toHaveBeenLastCalledWith("k7", stored);
  });

  it("certificate_without_its_key_is_noted", async () => {
    const { deps } = makeDeps();
    const rows = planSshImport(
      preview([
        host("a", { key: withCert("/k/a", CERT, { status: "missing" }) }),
      ]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(summary.problems).toContainEqual({
      alias: "a",
      message: "Certificate not imported: its key isn't imported",
    });
  });

  it("a refused certificate is noted and the host still imports", async () => {
    const { deps, createHost } = makeDeps({
      setKeyCertificate: vi.fn(
        async () => "This certificate is for a different key",
      ),
    });
    const rows = planSshImport(
      preview([host("a", { key: withCert("/k/a", CERT) })]),
      [],
    );
    const summary = await runSshImport(rows, {}, deps);
    expect(createHost).toHaveBeenCalledTimes(1);
    expect(summary.problems).toContainEqual({
      alias: "a",
      message:
        "Certificate not imported: This certificate is for a different key",
    });
  });
});

describe("telnet sessions", () => {
  it("telnet import creates a telnet host without a key", async () => {
    const rows = planImport(
      preview(
        [host("switch", { port: 2323, user: "admin", protocol: "telnet" })],
        "putty",
      ),
      { rootGroupId: null, groups: [], hosts: [] },
    );
    const { deps, createHost } = makeDeps({ groupId: null });
    await runImport(rows, {}, { ...deps, source: "putty" });
    const created = createHost.mock.calls[0][0];
    expect(created).toMatchObject({
      name: "switch",
      port: 2323,
      username: "admin",
      protocol: "telnet",
      authType: "none",
    });
    expect(created.keyId).toBeUndefined();
    expect(created.jumpChain).toBeUndefined();
    expect(created.proxy).toBeUndefined();
  });

  it("an SSH import saves protocol ssh", async () => {
    const rows = planImport(preview([host("web")], "putty"), {
      rootGroupId: null,
      groups: [],
      hosts: [],
    });
    const { deps, createHost } = makeDeps({ groupId: null });
    await runImport(rows, {}, { ...deps, source: "putty" });
    expect(createHost.mock.calls[0][0].protocol).toBe("ssh");
  });
});

describe("serial sessions", () => {
  it("serial import creates a serial host", async () => {
    const rows = planImport(
      preview(
        [
          host("console", {
            hostname: "COM3",
            port: 0,
            user: null,
            protocol: "serial",
            serial: {
              line: "COM3",
              speed: 115200,
              dataBits: 8,
              parity: "none",
              stopBits: 1,
              flow: "hardware",
            },
          }),
        ],
        "putty",
      ),
      { rootGroupId: null, groups: [], hosts: [] },
    );
    const { deps, createHost } = makeDeps({ groupId: null });
    await runImport(rows, {}, { ...deps, source: "putty" });
    expect(createHost.mock.calls[0][0]).toMatchObject({
      name: "console",
      address: "COM3",
      port: null,
      protocol: "serial",
      authType: "none",
      serial: {
        path: "COM3",
        baud: 115200,
        dataBits: 8,
        parity: "none",
        stopBits: 1,
        flow: "hardware",
      },
    });
  });
});
