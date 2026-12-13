import type { Suggestion } from "./suggestions";

export interface DirEntry {
  name: string;
  dir: boolean;
}

export interface PathSuggestions {
  /** Folder and file rows for the path being typed; lists its folder in the background. */
  matches(input: string): Suggestion[];
  /** Calls `cb` when a listing arrives; returns the unsubscribe. */
  onChange(cb: () => void): () => void;
}

/** A listing is reused this long, so typing a name doesn't list its folder on every key. */
const TTL = 5000;
const FOLDERS_ONLY = new Set(["cd", "pushd"]);
/** Escaped wherever they are: harmless mid-word, and `#`, `~`, `=` mean something at its start. */
const SHELL_CHARS = /[\s'"\\$`!&|;()<>*?[\]{}#~=]/g;
/** A backslash can't carry these (a line break would continue the line), so they're left out. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it finds
const CONTROL = /[\x00-\x1f\x7f]/;

const shellEscape = (s: string) => s.replace(SHELL_CHARS, "\\$&");

/**
 * The word being typed at an argument, unescaped, or null where no path fits: the command
 * itself, an option, a quoted or expanded argument.
 */
function argument(input: string): { command: string; word: string } | null {
  if (/['"]/.test(input)) return null;
  const spaces = [...input.matchAll(/(?<!\\) /g)];
  const last = spaces.at(-1)?.index;
  if (last === undefined) return null;
  const word = input.slice(last + 1).replace(/\\(.)/g, "$1");
  if (word.startsWith("-") || /[$*`]/.test(word)) return null;
  return { command: input.slice(0, spaces[0].index), word };
}

export function createPathSuggestions(opts: {
  /** Lists `dir` as typed (absolute, `~/…` or relative to `cwd`). */
  list: (cwd: string | null, dir: string) => Promise<DirEntry[]>;
  /** The shell's folder, when known. */
  cwd: () => string | null;
  /** Relative paths need `cwd` (SSH); a local shell's folder is known to the backend. */
  needsCwd: boolean;
}): PathSuggestions {
  const listings = new Map<string, { entries: DirEntry[]; at: number }>();
  const loading = new Set<string>();
  const listeners = new Set<() => void>();
  /** Bumped at each new command, so a listing for the last one is dropped. */
  let generation = 0;

  const load = (cwd: string | null, dir: string, key: string) => {
    loading.add(key);
    const started = generation;
    const done = (entries: DirEntry[]) => {
      loading.delete(key);
      if (started !== generation) return;
      listings.set(key, { entries, at: Date.now() });
      for (const cb of listeners) cb();
    };
    opts.list(cwd, dir).then(done, () => done([]));
  };

  return {
    matches(input) {
      const arg = argument(input);
      if (!arg) {
        // Typing a command: whatever comes next may run in another folder.
        if (!input.includes(" ")) {
          generation++;
          listings.clear();
          loading.clear();
        }
        return [];
      }
      const slash = arg.word.lastIndexOf("/");
      const dir = arg.word.slice(0, slash + 1);
      const base = arg.word.slice(slash + 1);
      const relative = !dir.startsWith("/") && !dir.startsWith("~");
      const cwd = opts.cwd();
      if (relative && opts.needsCwd && cwd === null) return [];

      const key = `${cwd}\0${dir}`;
      const listing = listings.get(key);
      if (!loading.has(key) && (!listing || Date.now() - listing.at > TTL))
        load(cwd, dir, key);
      if (!listing) return [];

      const foldersOnly = FOLDERS_ONLY.has(arg.command);
      return listing.entries
        .filter(
          (e) =>
            e.name.startsWith(base) &&
            !CONTROL.test(e.name) &&
            (e.dir || (!foldersOnly && e.name !== base)) &&
            (base.startsWith(".") || !e.name.startsWith(".")),
        )
        .sort(
          (a, b) =>
            Number(b.dir) - Number(a.dir) ||
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        )
        .map((e) => ({
          text:
            input +
            shellEscape(e.name.slice(base.length)) +
            (e.dir ? "/" : " "),
          source: e.dir ? "folder" : "file",
          label: e.name + (e.dir ? "/" : ""),
          bold: base.length,
          detail: e.dir ? "directory" : "file",
        }));
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
