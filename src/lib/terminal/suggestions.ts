import { historyMatches } from "./commandHistory";
import { COMMANDS } from "./commandList";
import { snippetMatches } from "./snippetSuggestions";

const MAX = 30;
const DESCRIBED = new Map(COMMANDS.map((c) => [c.name, c.description]));

export interface Suggestion {
  /** The whole command; taking it types what follows the typed text. */
  text: string;
  source: "history" | "snippet" | "command" | "folder" | "file";
  /** A snippet's name, a command's description or a path's kind. */
  detail?: string;
  /** Shown instead of the whole command (a path's name), with its first `bold` chars bold. */
  label?: string;
  bold?: number;
}

/**
 * What to offer for `prefix` on the host `hostKey`: `paths` for the argument being typed, its
 * own history, then snippets, then other hosts' history, then built-in commands while the
 * first word is typed, then the other programs `installed` where the shell runs.
 */
export function suggest(
  hostKey: string,
  prefix: string,
  paths: Suggestion[] = [],
  installed: readonly string[] = [],
): Suggestion[] {
  if (!prefix) return [];
  const { here, elsewhere } = historyMatches(hostKey, prefix);
  const all: Suggestion[] = [
    ...paths,
    ...here.map((text) => ({ text, source: "history" as const })),
    ...snippetMatches(prefix).map((s) => ({
      text: s.command,
      source: "snippet" as const,
      detail: s.name,
    })),
    ...elsewhere.map((text) => ({ text, source: "history" as const })),
  ];
  if (!prefix.includes(" ")) {
    const adds = (name: string) =>
      name.length > prefix.length && name.startsWith(prefix);
    // Ours first: a few hundred installed `g…` names would otherwise crowd out `git`.
    for (const c of COMMANDS)
      if (adds(c.name))
        all.push({ text: c.name, source: "command", detail: c.description });
    for (const name of [...installed].filter(adds).sort())
      if (!DESCRIBED.has(name)) all.push({ text: name, source: "command" });
  }
  const seen = new Set<string>();
  return all.filter((s) => !seen.has(s.text) && seen.add(s.text)).slice(0, MAX);
}
