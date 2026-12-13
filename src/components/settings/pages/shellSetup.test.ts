import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: vi.fn() }));
vi.mock("@/lib/terminal/commandHistory", () => ({
  clearCommandHistory: vi.fn(),
}));

import { SETUP } from "./ShellIntegration";

const hasBash = spawnSync("bash", ["--version"]).status === 0;

/** Runs an interactive bash on `script` and returns the OSC 133 marks it printed. */
function bashMarks(script: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "shetu-setup-"));
  writeFileSync(join(dir, "setup.bash"), SETUP.bash);
  // Prompts go to stderr and the hooks print to stdout: one stream keeps their order.
  const out = spawnSync(
    "bash",
    ["-c", "exec bash --norc --noprofile -i 2>&1"],
    {
      input: script.replaceAll("SETUP", join(dir, "setup.bash")),
      env: { PATH: process.env.PATH, HOME: dir, PS1: "$ ", TERM: "dumb" },
      encoding: "utf8",
    },
  );
  const marks = [...out.stdout.matchAll(/\x1b\]133;([A-D](?:;\d+)?)\x07/g)].map(
    (m) => m[1],
  );
  // Readline redraws a prompt (and its B mark) in place; that's harmless, so count it once.
  return marks.filter((mark, i) => mark !== "B" || marks[i - 1] !== "B");
}

describe.skipIf(!hasBash)("bash setup lines", () => {
  it("mark every prompt even when a prompt framework rebuilds PS1, and survive re-sourcing", () => {
    // A framework that redraws the prompt each time and clobbers $?, set up before our lines.
    const marks = bashMarks(
      [
        `__fw() { PS1='fw$ '; true; }`,
        `PROMPT_COMMAND=__fw`,
        `source SETUP`,
        `source SETUP`,
        `ls /nonexistent-x`,
        `nosuchcmd`,
        `echo hi`,
        ``,
      ].join("\n"),
    );
    const tail = marks.slice(marks.lastIndexOf("C") - 8);
    expect(tail).toEqual([
      "C",
      "D;2",
      "A",
      "B",
      "C",
      "D;127",
      "A",
      "B",
      "C",
      "D;0",
      "A",
      "B",
    ]);
  });
});
