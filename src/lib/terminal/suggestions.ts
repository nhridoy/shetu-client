import { historyMatches } from "./commandHistory";
import { COMMANDS } from "./commandList";
import { snippetMatches } from "./snippetSuggestions";

const MAX = 30;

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
 * first word is typed.
 */
export function suggest(
  hostKey: string,
  prefix: string,
  paths: Suggestion[] = [],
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
  if (!prefix.includes(" "))
    for (const c of COMMANDS)
      if (c.name.length > prefix.length && c.name.startsWith(prefix))
        all.push({ text: c.name, source: "command", detail: c.description });
  const seen = new Set<string>();
  return all.filter((s) => !seen.has(s.text) && seen.add(s.text)).slice(0, MAX);
}
