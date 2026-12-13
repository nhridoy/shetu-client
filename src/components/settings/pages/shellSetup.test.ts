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

/** The local bash's major.minor, or 0 without bash. */
const bashVersion = Number(
  // biome-ignore lint/suspicious/noTemplateCurlyInString: bash expands these, not JS
  spawnSync("bash", ["-c", 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'], {
    encoding: "utf8",
  }).stdout?.trim() || 0,
);
// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 133 marks start with ESC and end with BEL
const MARKS = /\x1b\]133;([A-D](?:;\d+)?)\x07/g;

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
  const marks = [...out.stdout.matchAll(MARKS)].map((m) => m[1]);
  // Readline redraws a prompt (and its B mark) in place; that's harmless, so count it once.
  return marks.filter((mark, i) => mark !== "B" || marks[i - 1] !== "B");
}

/** Every prompt's marks for three commands: one failing, one not found, one fine. */
const THREE = [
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
];
const run3 = (setup: string[]) => {
  const marks = bashMarks(
    [...setup, "ls /nonexistent-x", "nosuchcmd", "echo hi", ""].join("\n"),
  );
  return marks.slice(marks.lastIndexOf("C") - 8);
};

// PS0, which marks a command starting, needs bash 4.4.
describe.skipIf(bashVersion < 4.4)("bash setup lines", () => {
  it("keep working after a prompt hook that ends in a semicolon", () => {
    expect(run3([`PROMPT_COMMAND='true;'`, "source SETUP"])).toEqual(THREE);
  });

  it.skipIf(bashVersion < 5.1)(
    "mark the input last when PROMPT_COMMAND is a list of hooks",
    () => {
      expect(
        run3([`PROMPT_COMMAND=(true "PS1='fw$ '")`, "source SETUP"]),
      ).toEqual(THREE);
    },
  );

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
