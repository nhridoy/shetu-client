import { snippetVariables } from "@/lib/snippets/variables";
import { useSnippetStore } from "@/stores/snippets/snippetStore";

type Snippets = ReturnType<typeof useSnippetStore.getState>["snippets"];

const MAX_COMMAND = 1000;

/** The snippet list the commands were decrypted from. */
let source: Snippets | null = null;
let commands: string[] = [];
let generation = 0;
let watching = false;
const listeners = new Set<() => void>();

/** One line, nothing to fill in: typing it as-is is the whole snippet. */
const suggestable = (c: unknown): c is string =>
  typeof c === "string" &&
  !!c.trim() &&
  c.length <= MAX_COMMAND &&
  !/[\r\n]/.test(c) &&
  !snippetVariables(c).length;

function rebuild(snippets: Snippets) {
  source = snippets;
  commands = [];
  const current = ++generation;
  const ready = () => {
    for (const cb of listeners) cb();
  };
  // Empty: tell listeners now, so a suggestion of a deleted snippet comes down.
  if (!snippets.length) return ready();
  const { getDecryptedSnippet } = useSnippetStore.getState();
  void Promise.all(
    snippets.map((s) =>
      // A new snippet carries its command; listed or edited ones are read from the vault.
      s.data || !s.command
        ? getDecryptedSnippet(s.id).then(
            (full) => full?.command,
            () => undefined,
          )
        : Promise.resolve(s.command),
    ),
  ).then((list) => {
    if (current !== generation) return;
    commands = list.filter(suggestable);
    ready();
  });
}

// Watched from first use, so emptying the list (lock, sign-out) drops the commands at once.
function watch() {
  if (watching) return;
  watching = true;
  useSnippetStore.subscribe(({ snippets }) => {
    if (snippets !== source) rebuild(snippets);
  });
}

/** The first snippet (newest first) whose command starts with `prefix` and adds to it. */
export function suggestSnippet(prefix: string): string | null {
  watch();
  const { snippets } = useSnippetStore.getState();
  if (snippets !== source) rebuild(snippets);
  if (!prefix) return null;
  return (
    commands.find((c) => c.length > prefix.length && c.startsWith(prefix)) ??
    null
  );
}

/** Calls `cb` when decrypted snippet commands are ready; returns the unsubscribe. */
export function onSnippetsChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
