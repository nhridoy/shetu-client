import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  decrypt: vi.fn(async (data: string) => JSON.parse(data)),
  getRow: vi.fn(),
}));
vi.mock("@/lib/crypto/crypto", () => ({ decryptRowData: m.decrypt }));
vi.mock("@/lib/db/db", () => ({ getRow: m.getRow }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@/stores/vault/vaultStore", () => ({
  useVaultStore: { getState: () => ({ currentVaultId: null }) },
}));

type Mod = typeof import("./snippetSuggestions");
let s: Mod;
let store: typeof import("@/stores/snippets/snippetStore")["useSnippetStore"];
let auth: typeof import("@/stores/auth/authStore")["useAuthStore"];
const signIn = (id: string | null) =>
  auth.setState({
    user: id ? ({ id } as never) : null,
    localAccessAccountId: null,
  });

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
  m.getRow.mockReset();
  store = (await import("@/stores/snippets/snippetStore")).useSnippetStore;
  auth = (await import("@/stores/auth/authStore")).useAuthStore;
  signIn("acct-1");
  s = await import("./snippetSuggestions");
});

describe("snippet suggestions", () => {
  it("drop one account's snippets once another signs in or no one is", async () => {
    setSnippets([snippet("a", "docker compose up -d")]);
    s.snippetMatches("x");
    await flush();
    expect(s.suggestSnippet("docker c")).toBe("docker compose up -d");
    signIn(null);
    expect(s.suggestSnippet("docker c")).toBeNull();
    signIn("acct-2");
    await flush();
    // The list still holds the last account's snippets until this account's arrive.
    expect(s.suggestSnippet("docker c")).toBeNull();
    setSnippets([snippet("b", "docker ps -a")]);
    s.snippetMatches("x");
    await flush();
    expect(s.suggestSnippet("docker p")).toBe("docker ps -a");
    expect(s.suggestSnippet("docker c")).toBeNull();
  });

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

  it("tell listeners when the last snippet goes, so its suggestion is taken down", async () => {
    const changed = vi.fn();
    s.onSnippetsChange(changed);
    setSnippets([snippet("a", "uptime")]);
    s.suggestSnippet("up");
    await flush();
    changed.mockClear();
    setSnippets([]);
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("read the saved command of a snippet whose cached copy was cleared by an edit", async () => {
    m.getRow.mockResolvedValue({
      id: "a",
      name: "a",
      data: JSON.stringify({ command: "git pull --rebase" }),
    });
    // What updateSnippet leaves after saving only "Run on hosts" targets.
    setSnippets([
      { ...snippet("a", "x"), command: "", data: undefined } as never,
    ]);
    s.suggestSnippet("git");
    await flush();
    expect(m.getRow).toHaveBeenCalledWith("snippets", "a");
    expect(s.suggestSnippet("git p")).toBe("git pull --rebase");
  });

  it("list every matching snippet with its name, newest first", async () => {
    setSnippets([
      snippet("deploy", "git push origin main"),
      snippet("pull", "git pull --rebase"),
      snippet("logs", "journalctl -f"),
    ]);
    s.snippetMatches("g");
    await flush();
    expect(s.snippetMatches("git")).toEqual([
      { name: "deploy", command: "git push origin main" },
      { name: "pull", command: "git pull --rebase" },
    ]);
    expect(s.snippetMatches("")).toEqual([]);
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
