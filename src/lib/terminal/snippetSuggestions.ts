import { snippetVariables } from "@/lib/snippets/variables";
import { useAuthStore } from "@/stores/auth/authStore";
import { useSnippetStore } from "@/stores/snippets/snippetStore";

type Snippets = ReturnType<typeof useSnippetStore.getState>["snippets"];

const MAX_COMMAND = 1000;

/** The snippet list the commands were decrypted from. */
let source: Snippets | null = null;
let commands: { name: string; command: string }[] = [];
let generation = 0;
/** The account the commands were decrypted for. */
let owner: string | null = null;

const signedIn = () => {
  const { user, localAccessAccountId } = useAuthStore.getState();
  return user?.id ?? localAccessAccountId ?? null;
};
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
  owner = signedIn();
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
    commands = list.flatMap((command, i) =>
      suggestable(command) ? [{ name: snippets[i].name, command }] : [],
    );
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

/** Snippets (newest first) whose command starts with `prefix` and adds to it. */
export function snippetMatches(
  prefix: string,
): { name: string; command: string }[] {
  watch();
  const { snippets } = useSnippetStore.getState();
  if (source !== null && signedIn() !== owner) {
    // Another account (or none): the list still holds the last one's snippets until this
    // account's arrive, so nothing is offered from it.
    owner = signedIn();
    source = snippets;
    commands = [];
    generation++;
  } else if (snippets !== source) rebuild(snippets);
  if (!prefix) return [];
  return commands.filter(
    (c) => c.command.length > prefix.length && c.command.startsWith(prefix),
  );
}

/** The first snippet (newest first) whose command starts with `prefix` and adds to it. */
export function suggestSnippet(prefix: string): string | null {
  return snippetMatches(prefix)[0]?.command ?? null;
}

/** Calls `cb` when decrypted snippet commands are ready; returns the unsubscribe. */
export function onSnippetsChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
