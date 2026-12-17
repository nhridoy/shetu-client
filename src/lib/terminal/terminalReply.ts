/**
 * Replies xterm writes on its own (device attributes, cursor/status reports, focus and
 * mouse reports, OSC/DCS answers): they describe the pane, not anything the user typed.
 */
export const TERMINAL_REPLY =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences
  /^\x1b(?:\[[?>]?[\d;]*[cRnyIO$]|\[M[\s\S]{3}|\[<[\d;]+[Mm]|\]\d|P[\d>])/;
