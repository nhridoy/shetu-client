import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  file: new Map<string, unknown>(),
  saves: 0,
  locked: false,
  encrypt: vi.fn(async (plaintext: string, recordType: string) => {
    if (m.locked) throw new Error("vault locked");
    return `enc(${recordType}):${plaintext}`;
  }),
  decrypt: vi.fn(async (payload: string) => {
    if (m.locked) throw new Error("vault locked");
    return payload.replace(/^enc\(command_history\):/, "");
  }),
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(async (name: string) => {
    if (name !== "command-history.json") throw new Error(name);
    return {
      get: async (k: string) => m.file.get(k),
      set: async (k: string, v: unknown) => void m.file.set(k, v),
      delete: async (k: string) => m.file.delete(k),
      save: async () => void m.saves++,
    };
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@/lib/crypto/crypto", () => ({
  encryptSecret: m.encrypt,
  decryptSecret: m.decrypt,
}));

type Mod = typeof import("./commandHistory");
let h: Mod;
let auth: typeof import("@/stores/auth/authStore")["useAuthStore"];

const signIn = (id: string) =>
  auth.setState({ user: { id } as never, localAccessAccountId: null });

/** Lets the lazy load and its promise chain finish. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  m.file.clear();
  m.saves = 0;
  m.locked = false;
  m.encrypt.mockClear();
  auth = (await import("@/stores/auth/authStore")).useAuthStore;
  signIn("acct-1");
  h = await import("./commandHistory");
});

afterEach(() => vi.useRealTimers());

const saved = (account = "acct-1") => {
  const raw = m.file.get(account);
  if (typeof raw !== "string") return undefined;
  return JSON.parse(raw.replace(/^enc\(command_history\):/, ""));
};

describe("suggestions", () => {
  it("suggest the newest command that starts with what was typed", async () => {
    h.recordCommand("h1", "git status");
    h.recordCommand("h1", "git stash");
    await flush();
    expect(h.suggestCommand("h1", "git st")).toBe("git stash");
    expect(h.suggestCommand("h1", "git stat")).toBe("git status");
    expect(h.suggestCommand("h1", "git stash")).toBeNull();
    expect(h.suggestCommand("h1", "")).toBeNull();
    expect(h.suggestCommand("h2", "git")).toBeNull();
  });

  it("moves a repeated command to the newest place", async () => {
    h.recordCommand("h1", "ls -a");
    h.recordCommand("h1", "ls -l");
    h.recordCommand("h1", "ls -a");
    await flush();
    expect(h.suggestCommand("h1", "ls -")).toBe("ls -a");
  });

  it("keeps the newest 500 commands per host", async () => {
    for (let i = 0; i < 501; i++) h.recordCommand("h1", `cmd ${i}`);
    await flush();
    expect(h.suggestCommand("h1", "cmd 0")).toBeNull();
    expect(h.suggestCommand("h1", "cmd 1")).toBe("cmd 199");
    vi.advanceTimersByTime(1000);
    await flush();
    expect(saved().h1).toHaveLength(500);
  });
});

describe("storage", () => {
  it("saves encrypted, a second after the last command", async () => {
    h.recordCommand("h1", "uptime");
    await flush();
    expect(m.file.size).toBe(0);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(m.encrypt).toHaveBeenCalledWith(
      JSON.stringify({ h1: ["uptime"] }),
      "command_history",
    );
    expect(m.file.get("acct-1")).toMatch(/^enc\(command_history\):/);
    expect(m.saves).toBe(1);
  });

  it("loads saved commands and keeps ones run before the load finished", async () => {
    m.file.set(
      "acct-1",
      `enc(command_history):${JSON.stringify({ h1: ["df -h"] })}`,
    );
    h.recordCommand("h1", "du -sh");
    await flush();
    expect(h.suggestCommand("h1", "df")).toBe("df -h");
    vi.advanceTimersByTime(1000);
    await flush();
    expect(saved()).toEqual({ h1: ["df -h", "du -sh"] });
  });

  it("ignores malformed saved data", async () => {
    m.file.set(
      "acct-1",
      `enc(command_history):${JSON.stringify({ h1: [1, "ok", null] })}`,
    );
    h.suggestCommand("h1", "o");
    await flush();
    expect(h.suggestCommand("h1", "o")).toBe("ok");
  });

  it("keeps each account's commands apart", async () => {
    h.recordCommand("h1", "secret-tool one");
    await flush();
    signIn("acct-2");
    expect(h.suggestCommand("h1", "secret")).toBeNull();
    h.recordCommand("h1", "two");
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(saved("acct-1")).toEqual({ h1: ["secret-tool one"] });
    expect(saved("acct-2")).toEqual({ h1: ["two"] });
  });

  it("writes nothing while locked and saves once unlocked", async () => {
    m.file.set(
      "acct-1",
      `enc(command_history):${JSON.stringify({ h1: ["old"] })}`,
    );
    m.locked = true;
    h.recordCommand("h1", "while-locked");
    vi.advanceTimersByTime(1000);
    await flush();
    expect(m.file.get("acct-1")).toBe(
      `enc(command_history):${JSON.stringify({ h1: ["old"] })}`,
    );
    m.locked = false;
    vi.advanceTimersByTime(10_000);
    h.recordCommand("h1", "after");
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(saved()).toEqual({ h1: ["old", "while-locked", "after"] });
  });

  it("clears memory and the saved file", async () => {
    h.recordCommand("h1", "rm -rf build");
    vi.advanceTimersByTime(1000);
    await flush();
    await h.clearCommandHistory();
    expect(h.suggestCommand("h1", "rm")).toBeNull();
    expect(m.file.has("acct-1")).toBe(false);
  });

  it("records nothing without an account", async () => {
    auth.setState({ user: null, localAccessAccountId: null });
    h.recordCommand("h1", "ls");
    vi.advanceTimersByTime(1000);
    await flush();
    expect(h.suggestCommand("h1", "l")).toBeNull();
    expect(m.file.size).toBe(0);
  });
});

describe("historyKey", () => {
  it("uses the saved host, one key for local shells, and the address for direct connects", async () => {
    expect(h.historyKey({ hostId: "abc" })).toBe("abc");
    expect(h.historyKey({ hostId: "local_1", connectionType: "local" })).toBe(
      "local",
    );
    expect(
      h.historyKey({
        hostId: "direct_9",
        hostUsername: "root",
        hostAddress: "10.0.0.1",
        hostPort: 2222,
      }),
    ).toBe("direct:root@10.0.0.1:2222");
  });
});
