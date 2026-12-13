// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { attachShellIntegration } from "./shellIntegration";

const A = "\x1b]133;A\x07";
const B = "\x1b]133;B\x07";
const C = "\x1b]133;C\x07";
const D = (code: number) => `\x1b]133;D;${code}\x07`;

function setup(cols = 40, rows = 5) {
  const t = new Terminal({
    cols,
    rows,
    allowProposedApi: true,
    scrollback: 1000,
    convertEol: true,
  });
  const onCommand = vi.fn();
  const shell = attachShellIntegration(t, { onCommand });
  return { t, onCommand, shell };
}

const write = (t: Terminal, data: string) =>
  new Promise<void>((r) => t.write(data, r));

/** A prompt, the command echoed as typed, Enter, its output and exit code. */
const run = (cmd: string, code = 0, out = "") =>
  `${A}$ ${B}${cmd}\r\n${C}${out}${D(code)}`;

describe("recording commands", () => {
  it("records a command once it finishes", async () => {
    const { t, onCommand } = setup();
    await write(t, `${A}$ ${B}ls -la\r\n${C}total 0\r\n`);
    expect(onCommand).not.toHaveBeenCalled();
    await write(t, D(0));
    expect(onCommand).toHaveBeenCalledWith("ls -la");
  });

  it("leaves out commands that weren't found", async () => {
    const { t, onCommand } = setup();
    await write(t, run("sl", 127));
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("records failing commands that ran", async () => {
    const { t, onCommand } = setup();
    await write(t, run("false", 1));
    expect(onCommand).toHaveBeenCalledWith("false");
  });

  it("leaves out commands typed after a space", async () => {
    const { t, onCommand } = setup();
    await write(t, run(" export TOKEN=x"));
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("records on the next prompt when the shell never reports an exit code", async () => {
    const { t, onCommand } = setup();
    await write(t, `${A}$ ${B}make\r\n${C}done\r\n`);
    await write(t, `${A}$ `);
    expect(onCommand).toHaveBeenCalledWith("make");
  });

  it("leaves out commands spread over several lines", async () => {
    const { t, onCommand } = setup();
    await write(t, `${A}$ ${B}for i in 1\r\n> do echo\r\n${C}${D(0)}`);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("joins a command that wrapped onto the next row", async () => {
    const { t, onCommand } = setup(20);
    const cmd = "echo aaaaaaaaaa bbbbbbbbbb";
    await write(t, run(cmd));
    expect(onCommand).toHaveBeenCalledWith(cmd);
  });

  it("leaves out a command too long to read whole", async () => {
    const { t, onCommand } = setup(20, 5);
    await write(t, run(`echo ${"x".repeat(500)}`));
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("leaves out the gap a wide character leaves when it wraps", async () => {
    const { t, onCommand } = setup(20);
    await write(t, run(`echo ${"a".repeat(12)}界`));
    expect(onCommand).toHaveBeenCalledWith(`echo ${"a".repeat(12)}界`);
  });

  it("leaves out a command ending in an escaped space it can't tell from padding", async () => {
    const { t, onCommand } = setup();
    await write(t, run("touch name\\ "));
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("keeps a trailing no-break space, which bash reads as part of the argument", async () => {
    const { t, onCommand } = setup();
    await write(t, run("touch name "));
    expect(onCommand).toHaveBeenCalledWith("touch name ");
  });

  it("records each command once", async () => {
    const { t, onCommand } = setup();
    await write(t, run("pwd") + run("whoami"));
    await write(t, A);
    expect(onCommand.mock.calls).toEqual([["pwd"], ["whoami"]]);
  });

  it("ignores an exit code without a command", async () => {
    const { t, onCommand } = setup();
    await write(t, `${D(0)}${A}$ ${B}`);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("doesn't record a command cut short by a width change before it ran", async () => {
    const { t, onCommand, shell } = setup(40);
    await write(t, `${A}${"x".repeat(20)}$ ${B}`);
    t.resize(20, 5);
    await write(t, `echo hi\r\n${C}${D(0)}`);
    expect(onCommand).not.toHaveBeenCalledWith("cho hi");
    expect(onCommand).not.toHaveBeenCalled();
    expect(shell.input()).toBeNull();
  });
});

describe("input", () => {
  it("is what was typed after the prompt", async () => {
    const { t, shell } = setup();
    await write(t, `${A}$ ${B}git st`);
    expect(shell.input()).toBe("git st");
  });

  it("is empty at a fresh prompt and null once the command runs", async () => {
    const { t, shell } = setup();
    await write(t, `${A}$ ${B}`);
    expect(shell.input()).toBe("");
    await write(t, `ls\r\n${C}`);
    expect(shell.input()).toBeNull();
  });

  it("is null while the cursor isn't at the end of the input", async () => {
    const { t, shell } = setup();
    await write(t, `${A}$ ${B}git status\x1b[3D`);
    expect(shell.input()).toBeNull();
  });

  it("is null without shell marks", async () => {
    const { t, shell } = setup();
    await write(t, "$ git st");
    expect(shell.input()).toBeNull();
  });

  it("is null on the alternate screen", async () => {
    const { t, shell } = setup();
    await write(t, `${A}$ ${B}vim\x1b[?1049h`);
    expect(shell.input()).toBeNull();
  });
});

describe("jumping between prompts", () => {
  it("scrolls to the previous and next prompt", async () => {
    const { t, shell } = setup(40, 3);
    const out = "x\r\n".repeat(5);
    await write(t, `${run("one", 0, out)}${run("two", 0, out)}${A}$ ${B}`);
    const rows = () => t.buffer.active.viewportY;
    const bottom = rows();
    expect(shell.jump(-1)).toBe(true);
    const second = rows();
    expect(second).toBeLessThan(bottom);
    expect(t.buffer.active.getLine(second)?.translateToString(true)).toBe(
      "$ two",
    );
    shell.jump(-1);
    expect(t.buffer.active.getLine(rows())?.translateToString(true)).toBe(
      "$ one",
    );
    shell.jump(1);
    expect(rows()).toBe(second);
  });

  it("reports when there are no prompts to jump to", () => {
    const { shell } = setup();
    expect(shell.jump(-1)).toBe(false);
  });

  it("stops listening on dispose", async () => {
    const { t, onCommand, shell } = setup();
    shell.dispose();
    await write(t, run("ls"));
    expect(onCommand).not.toHaveBeenCalled();
    expect(shell.jump(-1)).toBe(false);
  });
});
