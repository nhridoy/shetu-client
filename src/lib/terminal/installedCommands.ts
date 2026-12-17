export interface InstalledCommands {
  /** The installed program names so far; lists them in the background when due. */
  names(): readonly string[];
  /** Calls `cb` when a listing arrives; returns the unsubscribe. */
  onChange(cb: () => void): () => void;
}

/** A local listing is reused this long, so a program installed meanwhile shows up soon after. */
const TTL = 60_000;

/** Lists the names again `ttl` after the last listing, twice as late after each failure. */
export function createInstalledCommands(
  list: () => Promise<string[]>,
  ttl = TTL,
): InstalledCommands {
  let names: readonly string[] = [];
  /** When the last listing started. */
  let at: number | null = null;
  let wait = ttl;
  /** A listing is running: a slow folder mustn't pile up more of them. */
  let pending = false;
  const listeners = new Set<() => void>();
  return {
    names() {
      if (!pending && (at === null || Date.now() - at >= wait)) {
        at = Date.now();
        pending = true;
        list()
          .finally(() => {
            pending = false;
          })
          .then(
            (got) => {
              names = got;
              wait = ttl;
              for (const cb of listeners) cb();
            },
            () => {
              // A slow host timed out: don't spend its link on the same listing every minute.
              wait = Math.min(wait * 2, ttl * 16);
            },
          );
      }
      return names;
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
