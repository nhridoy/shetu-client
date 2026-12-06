import type { Host, SerialSettings } from "@/stores/hosts/hostStore";

// Inline, not hostStore's helper: importing the store would load the auth listeners.
const isSsh = (h: { protocol?: Host["protocol"] }) =>
  (h.protocol ?? "ssh") === "ssh";

/** A key file a session points at (Rust `ImportKey`). */
export type ImportKey = {
  path: string;
  fileName: string;
  status: "ready" | "encrypted" | "missing" | "unreadable";
  fingerprint: string | null;
  keyType: string | null;
  /** Its OpenSSH user certificate, when one sits next to it (ssh_config only). */
  certificate?: string | null;
};

/** One session from another app (Rust `ImportedHost`). */
export type ImportedHost = {
  /** The source's own id; `jump` refers to it. */
  id: string;
  name: string;
  hostname: string;
  port: number;
  user: string | null;
  key: ImportKey | null;
  jump: string | null;
  /** ssh_config `ProxyCommand` (`"none"` turns an inherited proxy off). */
  proxyCommand?: string | null;
  folder: string[];
  tags: string[];
  /** `"telnet"` or `"serial"`; absent/null is SSH. */
  protocol?: "telnet" | "serial" | null;
  /** A serial session's line settings; `hostname` holds the line too. */
  serial?: ImportSerial | null;
};

/** Rust fills in 9600 8N1 for anything missing or out of range. */
export type ImportSerial = {
  line: string;
  speed: number;
} & Pick<SerialSettings, "dataBits" | "parity" | "stopBits" | "flow">;

export type ImportPreview = {
  source: string;
  origin: string;
  hosts: ImportedHost[];
  skipped: { name: string; reason: string }[];
};

export type ImportRow = {
  /** The source's id for this row. */
  id: string;
  /** The host name shown and created. */
  alias: string;
  hostname: string;
  user: string | null;
  port: number;
  key: ImportKey | null;
  keyNote?: string;
  /** Jump hosts in order, each another row's id or an existing Shetu host's name. */
  jumpChainAliases: string[] | null;
  jumpNote?: string;
  proxyCommand: string | null;
  folder: string[];
  tags: string[];
  existing: boolean;
  protocol?: "telnet" | "serial" | null;
  serial?: ImportSerial | null;
};

type GroupRef = { id: string; name: string; parentId?: string | null };

export type ImportDeps = {
  /** The group the dialog was opened in; folders go below it. */
  groupId: string | null;
  source?: string;
  groups: GroupRef[];
  existingKeys: { id: string; fingerprint?: string }[];
  existingHosts: {
    id: string;
    name: string;
    groupId?: string | null;
    protocol?: Host["protocol"];
  }[];
  readKey(path: string): Promise<string>;
  convertPpk(text: string, passphrase?: string): Promise<string>;
  importKey(k: {
    id: string;
    name: string;
    encryptedPrivateKey: string;
    passphrase?: string;
  }): Promise<void>;
  createGroup(g: {
    name: string;
    parentId: string | null;
  }): Promise<{ id: string } | null>;
  createHost(h: Partial<Host>): Promise<Host | null>;
  /** Saves a key's certificate unless it already has another: null on success, else why it was refused. */
  setKeyCertificate(keyId: string, certificate: string): Promise<string | null>;
  /** Saves a command proxy; null when it couldn't be saved. */
  createProxy?(p: { name: string; command: string }): Promise<{
    id: string;
  } | null>;
  newId(): string;
};

export type ImportSummary = {
  hostsImported: number;
  keysImported: number;
  problems: { alias: string; message: string }[];
};

/** A saved proxy's name for each distinct command: its program's file name, numbered on clashes. */
export function proxyNames(commands: string[]): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const command of commands) {
    if (names.has(command)) continue;
    // A leading `NAME=value` can hold a secret (quoted, with spaces), and names are stored
    // unencrypted: such commands get a neutral name.
    const program = /^[A-Za-z_]\w*=/.test(command.trim())
      ? ""
      : (command
          .trim()
          .match(/^"([^"]*)"|^'([^']*)'|^(\S+)/)
          ?.slice(1)
          .find(Boolean) ?? "");
    const base = program.split(/[\\/]/).pop() || "proxy";
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} ${n}`;
    used.add(name);
    names.set(command, name);
  }
  return names;
}

const MAX_JUMPS = 8;
const LOOP_NOTE =
  "Jump hosts loop back on themselves; imported without a jump host";
const LONG_NOTE = `More than ${MAX_JUMPS} jump hosts; imported without a jump host`;

const hopsOf = (jump: string | null | undefined): string[] =>
  (jump ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);

/**
 * A ProxyJump list flattened the way OpenSSH runs it: the first hop is reached
 * through its own jump hosts, later hops through the ones before them.
 */
function flattenJumps(
  hops: string[],
  byId: Map<string, ImportedHost>,
  seen: string[],
): string[] | "loop" | "long" {
  const first = hops[0];
  if (first === undefined) return [];
  if (seen.includes(first)) return "loop";
  // Deeper than the limit can't be imported anyway; stop before the stack does.
  if (seen.length > MAX_JUMPS) return "long";
  const before = flattenJumps(hopsOf(byId.get(first)?.jump), byId, [
    ...seen,
    first,
  ]);
  return typeof before === "string" ? before : [...before, ...hops];
}

const KEY_NOTES: Partial<Record<ImportKey["status"], string>> = {
  missing: "Key file not found; imported without a key",
  unreadable: "Key file couldn't be read; imported without a key",
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Codes from `convert_ppk`, in words. */
const PPK_ERRORS: Record<string, string> = {
  PPK_BAD_PASSPHRASE: "Wrong passphrase; imported without a key",
  PPK_ENCRYPTED: "No passphrase given; imported without a key",
};

/** The existing group a folder path resolves to below `root`; undefined if any part is new. */
function resolveFolder(
  folder: string[],
  root: string | null,
  groups: GroupRef[],
): string | null | undefined {
  let at: string | null = root;
  for (const name of folder) {
    const found = groups.find(
      (g) => (g.parentId ?? null) === at && same(g.name, name),
    );
    if (!found) return undefined;
    at = found.id;
  }
  return at;
}

export function planImport(
  preview: ImportPreview,
  ctx: {
    rootGroupId: string | null;
    groups: GroupRef[];
    hosts: {
      name: string;
      groupId?: string | null;
      protocol?: Host["protocol"];
    }[];
  },
): ImportRow[] {
  const byId = new Map(preview.hosts.map((h) => [h.id, h]));
  const where = preview.source === "ssh_config" ? "your config" : "this import";

  return preview.hosts.map((h) => {
    const target = resolveFolder(h.folder, ctx.rootGroupId, ctx.groups);
    const row: ImportRow = {
      id: h.id,
      alias: h.name,
      hostname: h.hostname,
      user: h.user,
      port: h.port,
      key: h.key,
      jumpChainAliases: null,
      // OpenSSH reads "none" in any case.
      proxyCommand: /^none$/i.test(h.proxyCommand?.trim() ?? "")
        ? "none"
        : h.proxyCommand?.trim() || null,
      folder: h.folder,
      tags: h.tags,
      protocol: h.protocol,
      serial: h.serial,
      // A folder group that doesn't exist yet can't hold a duplicate.
      existing:
        target !== undefined &&
        ctx.hosts.some(
          (e) => (e.groupId ?? null) === target && same(e.name, h.name),
        ),
    };
    const keyNote = h.key && KEY_NOTES[h.key.status];
    if (keyNote) row.keyNote = keyNote;

    const hops = hopsOf(h.jump);
    // OpenSSH's "ProxyJump none" switches jump hosts off.
    if (hops.length === 1 && same(hops[0], "none")) row.jumpChainAliases = [];
    else if (hops.length) {
      const chain = flattenJumps(hops, byId, [h.id]);
      // Only an SSH host can be a jump host.
      const named = (hop: string) => ctx.hosts.filter((e) => same(e.name, hop));
      const known = (hop: string) => named(hop).filter((e) => isSsh(e)).length;
      const notSsh =
        typeof chain !== "string" &&
        chain.find((hop) => !byId.has(hop) && !known(hop) && named(hop).length);
      const missing =
        typeof chain !== "string" &&
        chain.find((hop) => !byId.has(hop) && !known(hop));
      const ambiguous =
        typeof chain !== "string" &&
        chain.find((hop) => !byId.has(hop) && known(hop) > 1);
      if (
        chain === "loop" ||
        (chain !== "long" && new Set([h.id, ...chain]).size <= chain.length)
      )
        row.jumpNote = LOOP_NOTE;
      else if (notSsh)
        row.jumpNote = `Jump host ${notSsh} isn't an SSH host; imported without a jump host`;
      else if (missing)
        row.jumpNote = `Jump host ${missing} isn't in ${where} or Shetu`;
      else if (ambiguous)
        row.jumpNote = `Jump host ${ambiguous} matches more than one host in Shetu; imported without a jump host`;
      else if (chain === "long" || chain.length > MAX_JUMPS)
        row.jumpNote = LONG_NOTE;
      else row.jumpChainAliases = chain;
    }
    return row;
  });
}

export async function runImport(
  rows: ImportRow[],
  passphrases: Record<string, string>,
  deps: ImportDeps,
): Promise<ImportSummary> {
  const summary: ImportSummary = {
    hostsImported: 0,
    keysImported: 0,
    problems: [],
  };
  const existingHostId = (name: string, groupId?: string | null) =>
    deps.existingHosts.find(
      (e) =>
        same(e.name, name) &&
        (groupId === undefined || (e.groupId ?? null) === groupId),
    )?.id;

  const toCreate = rows.filter((r) => !r.existing);
  for (const r of rows)
    if (r.existing)
      summary.problems.push({
        alias: r.alias,
        message: "Already in Shetu; skipped",
      });

  // Folders → groups, parent before child, reusing existing ones by name + parent.
  const known: GroupRef[] = [...deps.groups];
  const targets = new Map<string, string | null>();
  for (const r of toCreate) {
    let at = deps.groupId;
    for (const name of r.folder) {
      const found = known.find(
        (g) => (g.parentId ?? null) === at && same(g.name, name),
      );
      if (found) {
        at = found.id;
        continue;
      }
      const created = await deps
        .createGroup({ name, parentId: at })
        .catch(() => null);
      if (!created) {
        summary.problems.push({
          alias: r.alias,
          message: `Couldn't create group ${name}; imported one level up`,
        });
        break;
      }
      known.push({ id: created.id, name, parentId: at });
      at = created.id;
    }
    targets.set(r.id, at);
  }

  // An existing row keeps its Shetu id so it can still be a jump target.
  const ids = new Map<string, string>();
  for (const r of rows)
    ids.set(
      r.id,
      (r.existing &&
        existingHostId(
          r.alias,
          resolveFolder(r.folder, deps.groupId, known) ?? null,
        )) ||
        deps.newId(),
    );

  // One outcome per distinct key file: a key id, or the reason it was skipped.
  const keys = new Map<string, { keyId?: string; problem?: string }>();
  for (const r of toCreate) {
    const k = r.key;
    if (!k || keys.has(k.path)) continue;
    if (k.status === "missing" || k.status === "unreadable") continue;
    const reused =
      k.fingerprint &&
      deps.existingKeys.find((e) => e.fingerprint === k.fingerprint)?.id;
    if (reused) {
      keys.set(k.path, { keyId: reused });
      continue;
    }
    const passphrase = passphrases[k.path];
    if (k.status === "encrypted" && !passphrase) {
      keys.set(k.path, {
        problem: "No passphrase given; imported without a key",
      });
      continue;
    }
    try {
      const id = deps.newId();
      let text = await deps.readKey(k.path);
      // PuTTY keys become OpenSSH text, re-encrypted with the same passphrase.
      if (text.trimStart().startsWith("PuTTY-User-Key-File-"))
        text = await deps.convertPpk(text, passphrase || undefined);
      await deps.importKey({
        id,
        name: k.fileName,
        encryptedPrivateKey: text,
        passphrase: k.status === "encrypted" ? passphrase : undefined,
      });
      summary.keysImported++;
      keys.set(k.path, { keyId: id });
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      keys.set(k.path, { problem: PPK_ERRORS[raw] ?? raw });
    }
  }

  // Certificates: one per key. A key that already has one keeps it.
  const certified = new Map<string, string>();
  for (const r of toCreate) {
    const certificate = r.key?.certificate?.trim();
    if (!r.key || !certificate) continue;
    const note = (message: string) =>
      summary.problems.push({ alias: r.alias, message });
    const keyId = keys.get(r.key.path)?.keyId;
    if (!keyId) {
      note("Certificate not imported: its key isn't imported");
      continue;
    }
    const earlier = certified.get(keyId);
    if (earlier !== undefined) {
      if (earlier !== certificate)
        note("Another certificate for this key was already imported");
      continue;
    }
    const refused = await deps
      .setKeyCertificate(keyId, certificate)
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (refused === "Key already has another certificate")
      note("Key already has another certificate; kept it");
    else if (refused) note(`Certificate not imported: ${refused}`);
    // Only a saved certificate closes the key; Rust settles later candidates.
    else certified.set(keyId, certificate);
  }

  // Only successfully created rows (or existing Shetu hosts) may be linked as jump hosts.
  const created = new Set<string>();
  const jumpId = (ref: string) => {
    const target = rows.find((x) => x.id === ref);
    if (!target)
      return deps.existingHosts.find((e) => same(e.name, ref) && isSsh(e))?.id;
    if (target.existing) return ids.get(ref);
    return created.has(ref) ? ids.get(ref) : undefined;
  };

  // One saved proxy per distinct command; "none" is "no proxy", not a command.
  const names = proxyNames(
    toCreate.flatMap((r) =>
      r.proxyCommand && r.proxyCommand !== "none" ? [r.proxyCommand] : [],
    ),
  );
  const proxyIds = new Map<string, string | null>();
  for (const [command, name] of names) {
    const saved = await deps.createProxy?.({ name, command }).catch(() => null);
    proxyIds.set(command, saved?.id ?? null);
  }
  // "skip": the proxy couldn't be saved, and the host must not connect without it.
  const proxyFor = (r: ImportRow): Host["proxy"] | undefined | "skip" => {
    if (!r.proxyCommand) return undefined;
    if (r.proxyCommand === "none") return { none: true };
    const id = proxyIds.get(r.proxyCommand);
    if (id) return { id };
    summary.problems.push({
      alias: r.alias,
      message: `Couldn't save proxy ${names.get(r.proxyCommand)}; host not imported`,
    });
    return "skip";
  };

  // A host comes after every hop of its chain; planImport refused loops.
  const ordered: ImportRow[] = [];
  const placed = new Set<string>();
  const pending = new Set(toCreate);
  const waiting = (r: ImportRow) =>
    (r.jumpChainAliases ?? []).some(
      (hop) =>
        hop !== r.id && toCreate.some((x) => x.id === hop && !placed.has(hop)),
    );
  while (pending.size) {
    const ready = [...pending].filter((r) => !waiting(r));
    // Never stall: a cycle that slipped through is created anyway, its links then dropped.
    for (const r of ready.length ? ready : [...pending]) {
      ordered.push(r);
      placed.add(r.id);
      pending.delete(r);
    }
  }
  for (const r of ordered) {
    const proxy = proxyFor(r);
    if (proxy === "skip") continue;
    for (const message of [r.keyNote, r.jumpNote])
      if (message) summary.problems.push({ alias: r.alias, message });
    const outcome = r.key ? keys.get(r.key.path) : undefined;
    if (outcome?.problem)
      summary.problems.push({ alias: r.alias, message: outcome.problem });
    const keyId = outcome?.keyId;
    const hopIds = r.jumpChainAliases?.map(jumpId);
    const lost = r.jumpChainAliases?.find((_, i) => !hopIds?.[i]);
    // Without its jump host it would connect directly (or through a group's proxy): skip it.
    if (lost) {
      const name = rows.find((x) => x.id === lost)?.alias ?? lost;
      summary.problems.push({
        alias: r.alias,
        message: `Jump host ${name} couldn't be imported; host not imported`,
      });
      continue;
    }
    try {
      const host = await deps.createHost({
        id: ids.get(r.id),
        name: r.alias,
        address: r.hostname,
        port: r.serial ? null : r.port,
        // ssh_config keeps its old default; other apps leave it to the connect prompt.
        // "" (not missing, which the store turns into root) means "ask when connecting".
        username: r.user ?? (deps.source === "ssh_config" ? "root" : ""),
        protocol: r.protocol ?? "ssh",
        ...(r.serial && {
          serial: {
            path: r.serial.line,
            baud: r.serial.speed,
            dataBits: r.serial.dataBits,
            parity: r.serial.parity,
            stopBits: r.serial.stopBits,
            flow: r.serial.flow,
          },
        }),
        // A Telnet login is typed at the prompt; nothing is saved for it on import.
        authType: r.protocol ? "none" : keyId ? "key" : "password",
        keyId,
        // A refused chain saves "no jump host", as its note says; a group's chain mustn't apply.
        jumpChain: r.jumpNote ? [] : (hopIds as string[] | undefined),
        proxy,
        groupId: targets.get(r.id) ?? deps.groupId,
        ...(r.tags.length ? { tags: r.tags } : {}),
      });
      if (host) {
        created.add(r.id);
        summary.hostsImported++;
      } else
        summary.problems.push({
          alias: r.alias,
          message: "Couldn't create host",
        });
    } catch (e) {
      summary.problems.push({
        alias: r.alias,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return summary;
}
