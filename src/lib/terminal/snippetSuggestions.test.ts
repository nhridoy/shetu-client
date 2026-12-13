import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  decrypt: vi.fn(async (data: string) => JSON.parse(data)),
}));
vi.mock("@/lib/crypto/crypto", () => ({ decryptRowData: m.decrypt }));
vi.mock("@/lib/db/db", () => ({}));
vi.mock("@/stores/vault/vaultStore", () => ({
  useVaultStore: { getState: () => ({ currentVaultId: null }) },
}));

type Mod = typeof import("./snippetSuggestions");
let s: Mod;
let store: typeof import("@/stores/snippets/snippetStore")["useSnippetStore"];

const snippet = (id: string, command: string) => ({
  id,
  name: id,
  command: "",
  tags: [],
  createdAt: "2026-12-13",
  data: JSON.stringify({ command }),
});
const setSnippets = (list: ReturnType<typeof snippet>[]) =>
  store.setState({ snippets: list });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(async () => {
  vi.resetModules();
  m.decrypt.mockClear();
  store = (await import("@/stores/snippets/snippetStore")).useSnippetStore;
  s = await import("./snippetSuggestions");
});

describe("snippet suggestions", () => {
  it("suggest a snippet that starts with what was typed, once decrypted", async () => {
    setSnippets([snippet("a", "docker compose up -d")]);
    expect(s.suggestSnippet("docker c")).toBeNull();
    await flush();
    expect(s.suggestSnippet("docker c")).toBe("docker compose up -d");
    expect(s.suggestSnippet("docker compose up -d")).toBeNull();
    expect(s.suggestSnippet("")).toBeNull();
  });

  it("leave out snippets with several lines or variables to fill in", async () => {
    setSnippets([
      snippet("a", "cd /srv\nmake"),
      snippet("b", "ssh {{host}}"),
      snippet("c", "cd /srv && make"),
    ]);
    s.suggestSnippet("x");
    await flush();
    expect(s.suggestSnippet("cd /srv")).toBe("cd /srv && make");
    expect(s.suggestSnippet("ssh")).toBeNull();
  });

  it("tell listeners when the snippets are ready, and decrypt each list once", async () => {
    const changed = vi.fn();
    s.onSnippetsChange(changed);
    setSnippets([snippet("a", "uptime")]);
    s.suggestSnippet("up");
    s.suggestSnippet("up");
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(m.decrypt).toHaveBeenCalledTimes(1);
  });

  it("forget the commands when the snippet list empties (lock, sign-out)", async () => {
    setSnippets([snippet("a", "uptime")]);
    s.suggestSnippet("up");
    await flush();
    setSnippets([]);
    await flush();
    expect(s.suggestSnippet("up")).toBeNull();
  });

  it("skip a snippet that can't be decrypted", async () => {
    m.decrypt.mockRejectedValueOnce(new Error("locked"));
    setSnippets([snippet("a", "uptime"), snippet("b", "uname -a")]);
    s.suggestSnippet("u");
    await flush();
    expect(s.suggestSnippet("upt")).toBeNull();
    expect(s.suggestSnippet("una")).toBe("uname -a");
  });
});
