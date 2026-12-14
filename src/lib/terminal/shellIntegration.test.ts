// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { attachShellIntegration, promptDir } from "./shellIntegration";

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

describe("without shell marks", () => {
  function typed(cols = 40) {
    const t = new Terminal({
      cols,
      rows: 5,
      allowProposedApi: true,
      scrollback: 1000,
      convertEol: true,
    });
    const onCommand = vi.fn();
    const shell = attachShellIntegration(t, {
      onCommand,
      readTyped: () => true,
    });
    /** A key pressed in the pane, then what the shell echoes back. */
    const key = async (data: string, echo = data) => {
      t.input(data, true);
      if (echo) await write(t, echo);
    };
    return { t, onCommand, shell, key };
  }

  it("records a typed command", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    await key("l");
    await key("s");
    await key("\r", "\r\nfile\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("ls");
  });

  it("waits for the next prompt before saving", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    for (const c of "ls") await key(c);
    await key("\r", "\r\n");
    expect(onCommand).not.toHaveBeenCalled();
    await write(t, "file\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("ls");
  });

  it("saves the whole command when Enter beats its echo", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    for (const c of "git st") await key(c);
    t.input("atus", true);
    t.input("\r", true);
    await write(t, "atus\r\nOn branch main\r\n$ ");
    expect(onCommand.mock.calls).toEqual([["git status"]]);
  });

  it("saves nothing from a command that continues on more lines", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    for (const c of "for i in a b; do") await key(c);
    await key("\r", "\r\n> ");
    for (const c of "echo $i; done") await key(c);
    await key("\r", "\r\na\r\nb\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("reads a prompt that wraps onto a second row", async () => {
    const { t, onCommand, key } = typed(20);
    await write(t, `${"x".repeat(25)}$ `);
    for (const c of "ls") await key(c);
    await key("\r", "\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("ls");
  });

  it("keeps the input when Ctrl+D edits a line with text on it", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    for (const c of "echo hel") await key(c);
    await key("\x04", "");
    for (const c of "lo") await key(c);
    await key("\r", "\r\nhello\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("echo hello");
  });

  it("records what the shell filled in", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    await key("g");
    await key("\t", "it status");
    await key("\r", "\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("git status");
  });

  it("saves nothing typed at a hidden prompt", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "[sudo] password: ");
    for (const c of "secret") await key(c, "");
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("skips one-character answers", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "Continue? [y/N] ");
    await key("y");
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("starts over after Ctrl+C", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    await key("a");
    await key("b");
    await key("\x03", "^C\r\n$ ");
    for (const c of "pwd") await key(c);
    await key("\r", "\r\n$ ");
    expect(onCommand.mock.calls).toEqual([["pwd"]]);
  });

  it("doesn't record a multi-line paste", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    await key("echo a\recho b\r", "echo a\r\n");
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("ignores a terminal reply before the first key", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "output");
    t.input("\x1b[?1;2c", false);
    await write(t, "\r\n$ ");
    await key("l");
    await key("s");
    await key("\r", "\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("ls");
  });

  it("ignores the alternate screen", async () => {
    const { t, onCommand, shell, key } = typed();
    await write(t, "\x1b[?1049h:");
    await key("w");
    await key("q");
    expect(shell.input()).toBeNull();
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("gives what's typed so far", async () => {
    const { t, shell, key } = typed();
    await write(t, "$ ");
    await key("g");
    await key("i");
    expect(shell.input()).toBe("gi");
  });

  it("jumps between typed commands", async () => {
    const { t, shell, key } = typed();
    for (const cmd of ["one", "two"]) {
      await write(t, "$ ");
      for (const c of cmd) await key(c);
      await key("\r", `\r\n${"out\r\n".repeat(6)}`);
    }
    expect(shell.jump(-1)).toBe(true);
    const top = t.buffer.active.viewportY;
    expect(t.buffer.active.getLine(top)?.translateToString(true)).toBe("$ two");
  });

  it("reads nothing typed when readTyped is off", async () => {
    const { t, onCommand } = setup();
    await write(t, "$ ");
    t.input("ls", true);
    await write(t, "ls");
    t.input("\r", true);
    await write(t, "\r\n");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("lets the shell's marks win", async () => {
    const { t, onCommand, key } = typed();
    await write(t, `${A}$ ${B}`);
    await key("l");
    await key("s");
    await key("\r", `\r\n${C}${D(0)}${A}$ ${B}`);
    expect(onCommand.mock.calls).toEqual([["ls"]]);
  });

  it("saves nothing typed at a question that shows the answer", async () => {
    const { t, onCommand, shell, key } = typed(60);
    await write(t, "AWS Secret Access Key [None]: ");
    for (const c of "wJalrXUtnFEMIK7MDENG") await key(c);
    expect(shell.input()).toBeNull();
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("saves nothing typed into a pager's search", async () => {
    const { t, onCommand, shell, key } = typed();
    await write(t, "commit 1234\r\n:");
    for (const c of "/bugfix") await key(c);
    expect(shell.input()).toBeNull();
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("saves nothing from a reverse history search", async () => {
    const { t, onCommand, key } = typed(60);
    await write(t, "$ ");
    await key("\x12", "\r(reverse-i-search)`': ");
    for (const c of "doc") await key(c, "");
    await write(t, "\r(reverse-i-search)`doc': docker ps");
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("saves nothing typed before the prompt came back", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ sleep 5\r\n");
    await key("l");
    await key("s");
    await write(t, "$ ");
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalledWith("ls$");
    expect(onCommand).not.toHaveBeenCalledWith("ls$ ls");
  });

  it("adds no space where a wide character typed ahead of Enter wrapped", async () => {
    const { t, onCommand, key } = typed(20);
    await write(t, "$ ");
    for (const c of `echo ${"a".repeat(12)}`) await key(c);
    await key("界", "");
    await key("\r", "");
    await write(t, "界\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith(`echo ${"a".repeat(12)}界`);
  });

  it("leaves a right-side prompt out", async () => {
    const { t, onCommand, shell, key } = typed();
    await write(t, "% ");
    for (const c of "ls -la") await key(c);
    // zsh draws RPROMPT at the far right and puts the cursor back.
    await write(t, "\x1b7\x1b[1;34H10:32\x1b8");
    expect(shell.input()).toBe("ls -la");
    await key("\r", "\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("ls -la");
  });

  it("saves nothing when text sits right after the cursor", async () => {
    const { t, onCommand, shell, key } = typed();
    await write(t, "% ");
    for (const c of "git s") await key(c);
    // A grey inline suggestion (zsh-autosuggestions), cursor left before it.
    await write(t, "tatus --short\x1b[13D");
    expect(shell.input()).toBeNull();
    await key("\r", "\r\n$ ");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("follows the prompt when the shell reprints it after a completion list", async () => {
    const { t, onCommand, shell, key } = typed();
    await write(t, "$ ");
    for (const c of "git ch") await key(c);
    await key("\t", "\r\ncheckout  cherry  cherry-pick\r\n$ git ch");
    expect(shell.input()).toBe("git ch");
    await key("e");
    await key("\r", "\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("git che");
  });

  it("follows the prompt after the screen is cleared", async () => {
    const { t, onCommand, key } = typed();
    await write(t, "$ ");
    for (const c of "ls") await key(c);
    await key("\x0c", "\x1b[H\x1b[2J$ ls");
    await key("\r", "\r\n$ ");
    expect(onCommand).toHaveBeenCalledWith("ls");
  });
});

describe("current folder", () => {
  it("reads the folder from common prompts", () => {
    expect(promptDir("u@h:~/src$ ")).toBe("~/src");
    expect(promptDir("u@h:~$ ")).toBe("~");
    expect(promptDir("[u@h ~]$ ")).toBe("~");
    expect(promptDir("h:/etc# ")).toBe("/etc");
    expect(promptDir("u@h:/var/log/nginx$")).toBe("/var/log/nginx");
    expect(promptDir("(venv) u@h:~/app$ ")).toBe("~/app");
    expect(promptDir("u@h:/srv/My Project$ ")).toBe("/srv/My Project");
    expect(promptDir("u@h:/srv/My /Docs$ ")).toBe("/srv/My /Docs");
    expect(promptDir("u@h:/srv/app[1]$ ")).toBe("/srv/app[1]");
  });

  it("finds no folder in prompts that show only its name", () => {
    expect(promptDir("➜  src ")).toBeNull();
    expect(promptDir("[u@h src]$ ")).toBeNull();
    expect(promptDir("% ")).toBeNull();
    expect(promptDir("$ ")).toBeNull();
  });

  function typed() {
    const t = new Terminal({ cols: 60, rows: 5, allowProposedApi: true });
    const shell = attachShellIntegration(t, {
      onCommand: vi.fn(),
      readTyped: () => true,
    });
    return { t, shell };
  }

  it("is the prompt's folder while typing", async () => {
    const { t, shell } = typed();
    await write(t, "u@h:~/src$ ");
    t.input("c", true);
    await write(t, "c");
    expect(shell.cwd()).toBe("~/src");
  });

  it("prefers the folder the shell reported", async () => {
    const { t, shell } = typed();
    await write(t, "\x1b]7;file://h/home/u/My%20Docs\x07u@h:~$ ");
    t.input("c", true);
    await write(t, "c");
    expect(shell.cwd()).toBe("/home/u/My Docs");
  });

  it("reads the folder of a marked prompt", async () => {
    const { t, shell } = setup(60);
    await write(t, `${A}h:/etc# ${B}c`);
    expect(shell.cwd()).toBe("/etc");
  });

  it("is unknown before anything is typed", async () => {
    const { t, shell } = typed();
    await write(t, "u@h:~/src$ ");
    expect(shell.cwd()).toBeNull();
  });
});
