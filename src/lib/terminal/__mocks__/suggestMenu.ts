import type { SuggestMenu } from "../suggestMenu";

/** For session tests whose xterm stand-in has no write events. */
export const attachSuggestMenu = (): SuggestMenu => ({
  handleKey: () => false,
  dispose() {},
  sent() {},
});
