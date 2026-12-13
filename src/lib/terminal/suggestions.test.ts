import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  here: [] as string[],
  elsewhere: [] as string[],
  snippets: [] as { name: string; command: string }[],
}));
const adds = (prefix: string) => (c: string) =>
  c.startsWith(prefix) && c.length > prefix.length;
vi.mock("./commandHistory", () => ({
  historyMatches: vi.fn((_key: string, prefix: string) => ({
    here: m.here.filter(adds(prefix)),
    elsewhere: m.elsewhere.filter(adds(prefix)),
  })),
}));
vi.mock("./snippetSuggestions", () => ({
  snippetMatches: vi.fn((prefix: string) =>
    m.snippets.filter((s) => adds(prefix)(s.command)),
  ),
}));

import { COMMANDS } from "./commandList";
import { suggest } from "./suggestions";

beforeEach(() => {
  m.here = [];
  m.elsewhere = [];
  m.snippets = [];
});

describe("suggest", () => {
  it("puts this host first, then snippets, other hosts and built-in commands", () => {
    m.here = ["git status"];
    m.snippets = [{ name: "pull", command: "git pull --rebase" }];
    m.elsewhere = ["git log"];
    expect(suggest("h1", "gi")).toEqual([
      { text: "git status", source: "history" },
      { text: "git pull --rebase", source: "snippet", detail: "pull" },
      { text: "git log", source: "history" },
      {
        text: "git",
        source: "command",
        detail: COMMANDS.find((c) => c.name === "git")?.description,
      },
    ]);
  });

  it("puts paths above history", () => {
    m.here = ["cd /srv"];
    const folder = {
      text: "cd Music/",
      source: "folder" as const,
      label: "Music/",
      bold: 0,
    };
    expect(suggest("h1", "cd ", [folder])).toEqual([
      folder,
      { text: "cd /srv", source: "history" },
    ]);
  });

  it("keeps the first of two equal texts", () => {
    m.here = ["git"];
    m.snippets = [{ name: "dup", command: "git status" }];
    m.elsewhere = ["git status"];
    expect(suggest("h1", "gi").map((s) => [s.text, s.source])).toEqual([
      ["git", "history"],
      ["git status", "snippet"],
    ]);
  });

  it("offers built-in commands only for the first word", () => {
    expect(suggest("h1", "gi").some((s) => s.source === "command")).toBe(true);
    expect(suggest("h1", "git ").some((s) => s.source === "command")).toBe(
      false,
    );
  });

  it("offers installed commands after the built-in ones, alphabetically, once each", () => {
    const got = suggest("h1", "cl", [], ["claude", "clear", "clangd"]);
    expect(got.map((s) => [s.text, s.source])).toEqual([
      ["clear", "command"],
      ["clangd", "command"],
      ["claude", "command"],
    ]);
    expect(got.find((s) => s.text === "clear")?.detail).toBe(
      COMMANDS.find((c) => c.name === "clear")?.description,
    );
    expect(got.find((s) => s.text === "claude")?.detail).toBeUndefined();
  });

  it("keeps built-in commands ahead of names only found installed", () => {
    const installed = Array.from({ length: 300 }, (_, i) => `g${i}tool`);
    const got = suggest("h1", "g", [], installed).map((s) => s.text);
    expect(got).toContain("git");
    expect(got.indexOf("git")).toBeLessThan(got.indexOf("g0tool"));
  });

  it("offers installed commands only for the first word", () => {
    expect(suggest("h1", "git cl", [], ["claude"])).toEqual([]);
  });

  it("only offers what adds to the typed text", () => {
    m.here = ["ls"];
    expect(suggest("h1", "ls").map((s) => s.text)).not.toContain("ls");
  });

  it("returns at most 30 and nothing for an empty prefix", () => {
    m.here = Array.from({ length: 50 }, (_, i) => `cmd ${i}`);
    expect(suggest("h1", "cmd")).toHaveLength(30);
    expect(suggest("h1", "")).toEqual([]);
  });
});

describe("built-in commands", () => {
  it("are unique, sorted and described", () => {
    const names = COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
    expect(COMMANDS.length).toBeGreaterThanOrEqual(120);
    for (const c of COMMANDS) expect(c.description.trim()).not.toBe("");
  });
});
