import type { Autosuggest } from "../autosuggest";

/** For session tests whose xterm stand-in has no write events. */
export const attachAutosuggest = (): Autosuggest => ({
  suggestion: () => null,
  handleKey: () => false,
  dispose() {},
});
