import { describe, expect, it, vi } from "vitest";
import { createPathSuggestions, type DirEntry } from "./pathSuggestions";

const HOME: DirEntry[] = [
  { name: "b.txt", dir: false },
  { name: "Music", dir: true },
  { name: ".config", dir: true },
  { name: "apps", dir: true },
  { name: "My Docs", dir: true },
];

function setup(
  entries: DirEntry[] | Error = HOME,
  opts: { cwd?: string | null; needsCwd?: boolean } = {},
) {
  const list = vi.fn((_cwd: string | null, _dir: string) =>
    entries instanceof Error
      ? Promise.reject(entries)
      : Promise.resolve(entries),
  );
  const paths = createPathSuggestions({
    list,
    cwd: () => (opts.cwd === undefined ? "~" : opts.cwd),
    needsCwd: opts.needsCwd ?? true,
  });
  const changed = vi.fn();
  paths.onChange(changed);
  /** Asks, lets the listing arrive, asks again. */
  const ask = async (input: string) => {
    paths.matches(input);
    await new Promise((r) => setTimeout(r));
    return paths.matches(input);
  };
  return { list, paths, changed, ask };
}

describe("path suggestions", () => {
  it("offers folders only after cd, sorted, with a slash", async () => {
    const { ask, changed, list } = setup();
    const got = await ask("cd ");
    expect(list).toHaveBeenCalledWith("~", "");
    expect(changed).toHaveBeenCalled();
    expect(got.map((s) => s.text)).toEqual([
      "cd apps/",
      "cd Music/",
      "cd My\\ Docs/",
    ]);
    expect(got[0]).toMatchObject({
      source: "folder",
      label: "apps/",
      bold: 0,
      detail: "directory",
    });
  });

  it("offers files after folders for other commands", async () => {
    const { ask } = setup();
    const got = await ask("cat ");
    expect(got.map((s) => s.text)).toEqual([
      "cat apps/",
      "cat Music/",
      "cat My\\ Docs/",
      "cat b.txt ",
    ]);
    expect(got[3]).toMatchObject({
      source: "file",
      label: "b.txt",
      detail: "file",
    });
  });

  it("lists the typed folder and filters by the typed name", async () => {
    const { ask, list } = setup([
      { name: "src", dir: true },
      { name: "shetu", dir: true },
      { name: "docs", dir: true },
    ]);
    const got = await ask("vim apps/s");
    expect(list).toHaveBeenCalledWith("~", "apps/");
    expect(got.map((s) => s.text)).toEqual([
      "vim apps/shetu/",
      "vim apps/src/",
    ]);
    expect(got[0]).toMatchObject({ label: "shetu/", bold: 1 });
  });

  it("shows hidden entries once a dot is typed", async () => {
    const { ask } = setup();
    expect((await ask("cd .")).map((s) => s.text)).toEqual(["cd .config/"]);
  });

  it("matches and escapes names with spaces", async () => {
    const { ask } = setup();
    const got = await ask("cd My\\ D");
    expect(got.map((s) => s.text)).toEqual(["cd My\\ Docs/"]);
    expect(got[0]).toMatchObject({ label: "My Docs/", bold: 4 });
  });

  it("escapes shell characters in names", async () => {
    const { ask } = setup([{ name: "a'b $(c)", dir: false }]);
    expect((await ask("rm ")).map((s) => s.text)).toEqual([
      "rm a\\'b\\ \\$\\(c\\) ",
    ]);
  });

  it("escapes characters the shell would read as a comment or expand", async () => {
    const { ask } = setup([
      { name: "#notes#", dir: false },
      { name: "~x", dir: false },
      { name: "=y", dir: false },
    ]);
    expect((await ask("rm ")).map((s) => s.text)).toEqual([
      "rm \\#notes\\# ",
      "rm \\=y ",
      "rm \\~x ",
    ]);
  });

  it("offers nothing after an unfinished backslash", async () => {
    const { ask } = setup([{ name: "a\\;id", dir: false }]);
    expect(await ask("cat a\\")).toEqual([]);
    expect((await ask("cat a\\\\")).map((s) => s.text)).toEqual([
      "cat a\\\\\\;id ",
    ]);
  });

  it("leaves out names with control characters", async () => {
    const { ask } = setup([
      { name: "a\nb", dir: false },
      { name: "ok", dir: false },
    ]);
    expect((await ask("rm ")).map((s) => s.text)).toEqual(["rm ok "]);
  });

  it("offers nothing for the command itself, options or quotes", async () => {
    const { ask, list } = setup();
    expect(await ask("cd")).toEqual([]);
    expect(await ask("ls -l")).toEqual([]);
    expect(await ask("cat 'a")).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it("offers nothing on a line that's only spaces", async () => {
    const { ask, list } = setup();
    expect(await ask(" ")).toEqual([]);
    expect(await ask("   ")).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it("knows the command after leading spaces", async () => {
    const { ask } = setup();
    expect((await ask(" cd ")).map((s) => s.text)).toEqual([
      " cd apps/",
      " cd Music/",
      " cd My\\ Docs/",
    ]);
  });

  it("needs the folder for relative paths when the shell's isn't known", async () => {
    const { ask, list } = setup(HOME, { cwd: null });
    expect(await ask("cd ")).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    await ask("cd /etc/");
    expect(list).toHaveBeenCalledWith(null, "/etc/");
  });

  it("lists relative paths without a folder when the backend knows it", async () => {
    const { ask, list } = setup(HOME, { cwd: null, needsCwd: false });
    expect((await ask("cd a")).map((s) => s.text)).toEqual(["cd apps/"]);
    expect(list).toHaveBeenCalledWith(null, "");
  });

  it("lists a folder once while typing, even when listing fails", async () => {
    const { ask, paths, list } = setup(new Error("no sftp"));
    await ask("cd ");
    paths.matches("cd a");
    paths.matches("cd ap");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("lists a folder named ~ when the ~ is escaped, not the home folder", async () => {
    const { ask, list } = setup();
    await ask("cat \\~/");
    expect(list).toHaveBeenCalledWith("~", "./~/");
  });

  it("keeps the newer listing's loading mark when an older one finishes", async () => {
    const replies: ((e: DirEntry[]) => void)[] = [];
    const list = vi.fn(
      () => new Promise<DirEntry[]>((r) => void replies.push(r)),
    );
    const paths = createPathSuggestions({
      list,
      cwd: () => "~",
      needsCwd: true,
    });
    paths.matches("cd ");
    paths.matches("cd");
    paths.matches("cd ");
    replies[0]([]);
    await new Promise((r) => setTimeout(r));
    paths.matches("cd a");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("lists again after a reset (a command was run)", async () => {
    const { ask, paths, list } = setup();
    await ask("ls ");
    paths.reset();
    await ask("ls ");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("lists again for the next command", async () => {
    const { ask, paths, list } = setup();
    await ask("cd ");
    paths.matches("l");
    await ask("ls ");
    expect(list).toHaveBeenCalledTimes(2);
  });
});
