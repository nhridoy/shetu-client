export interface InstalledCommands {
  /** The installed program names so far; lists them in the background when due. */
  names(): readonly string[];
  /** Calls `cb` when a listing arrives; returns the unsubscribe. */
  onChange(cb: () => void): () => void;
}

/** A listing is reused this long, so a program installed meanwhile shows up soon after. */
const TTL = 60_000;

export function createInstalledCommands(
  list: () => Promise<string[]>,
): InstalledCommands {
  let names: readonly string[] = [];
  /** When the last listing started; a failed one also waits out the TTL. */
  let at: number | null = null;
  const listeners = new Set<() => void>();
  return {
    names() {
      if (at === null || Date.now() - at >= TTL) {
        at = Date.now();
        list().then(
          (got) => {
            names = got;
            for (const cb of listeners) cb();
          },
          () => {},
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
