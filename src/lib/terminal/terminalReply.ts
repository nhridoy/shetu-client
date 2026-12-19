/**
 * Replies xterm writes on its own (device attributes, cursor/status reports, focus and
 * mouse reports, window and cell sizes, graphics attributes, OSC/DCS answers): they
 * describe the pane, not anything the user typed. `?` keeps Shift+F4 (`ESC[1;2S`) a key.
 * xterm sends each CSI reply on its own, so those must be the whole chunk: a raw paste
 * that only starts like one is typing.
 */
export const TERMINAL_REPLY =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences
  /^\x1b(?:(?:\[[?>]?[\d;]*\$?[cRnyIO]|\[[468];[\d;]*t|\[\?[\d;]*S|\[M[\s\S]{3}|\[<[\d;]+[Mm])$|\]\d|P[\d>])/;
