import type { ShellIntegration } from "../shellIntegration";

/** For session tests whose xterm stand-in has no parser. */
export const attachShellIntegration = (): ShellIntegration => ({
  input: () => null,
  cwd: () => null,
  jump: () => false,
  dispose() {},
});
