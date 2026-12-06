import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { getDeviceId } from "@/lib/common/device";
import { runSerial } from "@/lib/common/runSerial";
import { decryptRowData } from "@/lib/crypto/crypto";
import type { SyncRow } from "@/lib/db/db";
import { deleteRow, getRow, listRows, upsertRow } from "@/lib/db/db";
import { useKeyStore } from "@/stores/keys/keyStore";
import { useVaultStore } from "@/stores/vault/vaultStore";

export type Startup =
  | { snippetId: string }
  | { command: string }
  | { none: true }
  | null;

export interface Host {
  id: string;
  name: string;
  address: string;
  port: number | null;
  username?: string;
  groupId?: string | null;
  tags: string[];
  color?: string;
  icon?: string;
  os?: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  vaultId?: string;
  authType?: "inherit" | "password" | "key" | "both" | "none" | "identity";
  identityId?: string | null;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  keyId?: string | null;
  /** null: inherit from the groups; []: no jump host. */
  jumpChain?: string[] | null;
  proxy?: HostProxy;
  keepaliveSecs?: number | null;
  forwardAgent?: boolean | null;
  env?: { name: string; value: string }[];
  startup?: Startup;
  /** Absent means SSH. */
  protocol?: "ssh" | "telnet" | "serial";
  /** A Serial host's port and line settings. */
  serial?: SerialSettings;
  /** @internal encrypted payload blob — kept for on-demand decrypt, never render */
  data?: string;
}

export type HostProtocol = NonNullable<Host["protocol"]>;

export interface SerialSettings {
  path: string;
  baud: number;
  dataBits: 5 | 6 | 7 | 8;
  parity: "none" | "even" | "odd" | "mark" | "space";
  stopBits: 1 | 2;
  flow: "none" | "software" | "hardware";
}

const PARITIES = ["none", "even", "odd", "mark", "space"] as const;
const FLOWS = ["none", "software", "hardware"] as const;

/** Stored serial settings with 9600 8N1 defaults; undefined without a port. */
function cleanSerial(v: unknown): SerialSettings | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.path !== "string" || !o.path.trim()) return undefined;
  const pick = <T extends string>(x: unknown, allowed: readonly T[]): T =>
    allowed.includes(x as T) ? (x as T) : allowed[0];
  return {
    path: o.path.trim(),
    baud:
      typeof o.baud === "number" && Number.isInteger(o.baud) && o.baud > 0
        ? o.baud
        : 9600,
    dataBits: [5, 6, 7, 8].includes(o.dataBits as number)
      ? (o.dataBits as SerialSettings["dataBits"])
      : 8,
    parity: pick(o.parity, PARITIES),
    stopBits: o.stopBits === 2 ? 2 : 1,
    flow: pick(o.flow, FLOWS),
  };
}
export const hostProtocol = (h: Pick<Host, "protocol">): HostProtocol =>
  h.protocol ?? "ssh";

/** Payload keys only an SSH host uses; a Telnet/Serial save drops them. */
const SSH_ONLY_KEYS = [
  "privateKey",
  "passphrase",
  "identityId",
  "jumpChain",
  "jumpHostId",
  "proxy",
  "keepaliveSecs",
  "forwardAgent",
  "env",
  "startup",
] as const;

function cleanProtocol(v: unknown): HostProtocol {
  return v === "telnet" || v === "serial" ? v : "ssh";
}

/** Drop SSH-only keys from a non-SSH payload, in place. */
function stripSshOnly(p: Record<string, unknown>): Record<string, unknown> {
  if (cleanProtocol(p.protocol) !== "ssh")
    for (const k of SSH_ONLY_KEYS) delete p[k];
  return p;
}

/** null: inherit from the groups; `{ none: true }`: no proxy; `{ id }`: a saved proxy. */
export type HostProxy = null | { none: true } | { id: string };

export interface Group {
  id: string;
  name: string;
  parentId?: string | null;
  vaultId?: string;
  sortOrder: number;
  createdAt: string;
  // Encrypted fields: only populated by getDecryptedGroup.
  username?: string | null;
  port?: number | null;
  authType?: "password" | "key" | "both" | "none" | "identity" | null;
  identityId?: string | null;
  password?: string | null;
  keyId?: string | null;
  keepaliveSecs?: number | null;
  env?: { name: string; value: string }[];
  startup?: Startup;
  forwardAgent?: boolean | null;
  jumpChain?: string[] | null;
  proxy?: HostProxy;
}

interface HostState {
  hosts: Host[];
  groups: Group[];
  selectedHost: Host | null;
  isLoading: boolean;
  error: string | null;

  fetchHosts: (vaultId?: string) => Promise<void>;
  fetchGroups: (vaultId?: string) => Promise<void>;
  createHost: (
    host: Partial<Host>,
    opts?: { probeOs?: boolean },
  ) => Promise<Host | null>;
  /** False when the save failed (the reason is in `error`). */
  updateHost: (
    id: string,
    host: Partial<Host>,
    opts?: { passwordAuth?: boolean },
  ) => Promise<boolean>;
  deleteHost: (id: string) => Promise<void>;
  selectHost: (host: Host | null) => void;
  getDecryptedHost: (hostId: string) => Promise<Host | null>;
  updateHostOs: (hostId: string, os: string) => Promise<void>;
  updateHostGroup: (hostId: string, groupId: string) => Promise<void>;
  reorderHosts: (orderedIds: string[]) => Promise<void>;
  getCredentialsForHost: (
    hostId: string,
  ) => Promise<{ password: string; privateKey: string; passphrase: string }>;
  getDecryptedGroup: (id: string) => Promise<Group | null>;
  /** The created group, or null on failure (the store's `error` says why). */
  createGroup: (group: Partial<Group>) => Promise<Group | null>;
  updateGroup: (id: string, group: Partial<Group>) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;
  clearError: () => void;
}

interface HostPayload {
  address: string;
  port: number | null;
  username: string;
  password?: string;
  identityId?: string | null;
  /** null: inherit from the groups; []: no jump host. */
  jumpChain?: string[] | null;
  proxy?: HostProxy;
  keepaliveSecs?: number | null;
  forwardAgent?: boolean | null;
  env?: { name: string; value: string }[];
  startup?: Startup;
  protocol?: HostProtocol;
  serial?: SerialSettings;
}

type GroupFields = Pick<
  Group,
  | "username"
  | "port"
  | "authType"
  | "identityId"
  | "password"
  | "keyId"
  | "keepaliveSecs"
  | "env"
  | "startup"
  | "forwardAgent"
  | "jumpChain"
  | "proxy"
>;
const GROUP_KEYS: (keyof GroupFields)[] = [
  "username",
  "port",
  "authType",
  "identityId",
  "password",
  "keyId",
  "keepaliveSecs",
  "env",
  "startup",
  "forwardAgent",
  "jumpChain",
  "proxy",
];

function parseTags(tags: string | null | undefined): string[] {
  if (!tags) return [];
  try {
    const parsed = JSON.parse(tags);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** List-safe mapping: reads plaintext columns only, no decryption. Sensitive
 * fields (address/port/username/password) are empty until getDecryptedHost. */
function hostFromRow(row: SyncRow): Host {
  return {
    id: row.id,
    name: row.name ?? "",
    address: "",
    port: 22,
    username: undefined,
    groupId: row.group_id ?? null,
    tags: parseTags(row.tags),
    color: row.color ?? "#64748b",
    os: row.os ?? undefined,
    sortOrder: row.sort_order,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    vaultId: row.vault_id,
    authType: (row.auth_type as Host["authType"]) ?? "password",
    password: undefined,
    keyId: row.key_id ?? undefined,
    data: row.data ?? "",
  };
}

function cleanStartup(v: unknown): Startup {
  const s = v as Record<string, unknown> | null | undefined;
  if (!s || typeof s !== "object") return null;
  if (typeof s.snippetId === "string" && s.snippetId)
    return { snippetId: s.snippetId };
  if (typeof s.command === "string") return { command: s.command };
  return s.none === true ? { none: true } : null;
}

const cleanKeepalive = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const cleanPort = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535
    ? v
    : null;

const cleanForward = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;

const cleanEnv = (v: unknown): { name: string; value: string }[] =>
  Array.isArray(v)
    ? v.filter(
        (e): e is { name: string; value: string } =>
          typeof e?.name === "string" && typeof e?.value === "string",
      )
    : [];

/** Map a decrypted payload onto Host fields, tolerating junk stored values. */
function hostFieldsFromPayload(
  payload: Partial<HostPayload>,
): Pick<
  Host,
  | "address"
  | "port"
  | "username"
  | "password"
  | "identityId"
  | "jumpChain"
  | "proxy"
  | "keepaliveSecs"
  | "forwardAgent"
  | "env"
  | "startup"
  | "protocol"
  | "serial"
> {
  const p = payload as Record<string, unknown>;
  return {
    protocol: cleanProtocol(p.protocol),
    serial: cleanSerial(p.serial),
    address: payload.address ?? "",
    port: cleanPort(payload.port),
    username: payload.username ?? "root",
    password: payload.password,
    identityId: typeof p.identityId === "string" ? p.identityId : null,
    jumpChain: jumpChainOf(p),
    proxy: cleanProxy(p.proxy),
    keepaliveSecs: cleanKeepalive(p.keepaliveSecs),
    forwardAgent: cleanForward(p.forwardAgent),
    env: cleanEnv(p.env),
    startup: cleanStartup(p.startup),
  };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function cleanProxy(v: unknown): HostProxy {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.none === true) return { none: true };
  return typeof o.id === "string" && o.id ? { id: o.id } : null;
}

/** A stored chain, or a legacy single jump host as a one-hop chain; null means inherit. */
function jumpChainOf(p: Record<string, unknown>): string[] | null {
  // Junk stays (shown as a missing host): dropping it would save a shorter route.
  if (Array.isArray(p.jumpChain))
    return p.jumpChain.map((id) => (typeof id === "string" ? id : ""));
  // Not a list: one entry that matches no host, so it can't save back as a working route.
  if (p.jumpChain != null) return [""];
  if (
    p.jumpChain === undefined &&
    typeof p.jumpHostId === "string" &&
    p.jumpHostId
  )
    return [p.jumpHostId];
  return null;
}

/** Map a decrypted group payload onto Group fields, tolerating junk. */
function groupFieldsFromPayload(p: Record<string, unknown>): GroupFields {
  const auth = p.authType;
  return {
    username: str(p.username),
    port: cleanPort(p.port),
    authType:
      auth === "password" ||
      auth === "key" ||
      auth === "both" ||
      auth === "none" ||
      auth === "identity"
        ? auth
        : null,
    identityId: str(p.identityId),
    password: str(p.password),
    keyId: str(p.keyId),
    keepaliveSecs: cleanKeepalive(p.keepaliveSecs),
    env: cleanEnv(p.env),
    startup: cleanStartup(p.startup),
    forwardAgent: cleanForward(p.forwardAgent),
    jumpChain: p.jumpChain == null ? null : jumpChainOf(p),
    proxy: cleanProxy(p.proxy),
  };
}

/**
 * The list is built from plaintext columns; this fills in the non-secret payload
 * fields it needs (kind, jump chain) afterwards. Secrets never enter the list.
 */
async function loadListFields(rows: SyncRow[]): Promise<void> {
  const loaded = await Promise.all(
    rows.map(async (row) => {
      if (!row.data) return null;
      try {
        const p = ((await decryptRowData(row.data)) ?? {}) as Record<
          string,
          unknown
        >;
        return {
          id: row.id,
          data: row.data,
          protocol: cleanProtocol(p.protocol),
          jumpChain: jumpChainOf(p),
          serial: cleanSerial(p.serial),
        };
      } catch {
        return null;
      }
    }),
  );
  const byId = new Map(loaded.flatMap((f) => (f ? [[f.id, f]] : [])));
  useHostStore.setState((s) => ({
    hosts: s.hosts.map((h) => {
      const f = byId.get(h.id);
      // A save since the read carries its own values.
      return f && f.data === h.data
        ? {
            ...h,
            protocol: f.protocol,
            jumpChain: f.jumpChain,
            serial: f.serial,
          }
        : h;
    }),
  }));
}

/** Full host with decrypted credentials — decrypt on demand. */
async function decryptHostRow(row: SyncRow): Promise<Host> {
  const payload = ((await decryptRowData(row.data)) ??
    {}) as Partial<HostPayload>;
  return { ...hostFromRow(row), ...hostFieldsFromPayload(payload) };
}

/** Encrypted group fields present in a patch (undefined = leave alone). */
function definedFields(g: Partial<Group>): Partial<GroupFields> {
  return Object.fromEntries(
    GROUP_KEYS.filter((k) => g[k] !== undefined).map((k) => [k, g[k]]),
  );
}

function newId(): string {
  return crypto.randomUUID();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function probeHostOs(hostId: string): Promise<void> {
  try {
    const { useHostPingStore } = await import("@/stores/hosts/hostPingStore");
    useHostPingStore.setState((s) => ({
      pings: { ...s.pings, [hostId]: { status: "pinging" } },
    }));
    const hostStore = useHostStore.getState();
    const result = await invoke<{
      reachable: boolean;
      latency_ms: number | null;
      os: string | null;
    }>("ping_host_saved", { hostId, detectOs: true });
    if (result.os) {
      await hostStore.updateHostOs(hostId, result.os);
    }
    useHostPingStore.setState((s) => ({
      pings: {
        ...s.pings,
        [hostId]: {
          status: result.reachable ? "reachable" : "unreachable",
          latencyMs: result.latency_ms ?? undefined,
          os: result.os ?? undefined,
        },
      },
    }));
  } catch {
    // Silent — connect-time detection covers failures
  }
}

export const useHostStore = create<HostState>((set, get) => ({
  hosts: [],
  groups: [],
  selectedHost: null,
  isLoading: false,
  error: null,

  fetchHosts: async (vaultId) => {
    const vid = vaultId ?? useVaultStore.getState().currentVaultId;
    if (!vid) {
      set({ isLoading: false });
      return;
    }
    set({ isLoading: true, error: null });
    try {
      const rows = await listRows("hosts", vid);
      const hosts = rows.map((row) => hostFromRow(row));
      set({ hosts, isLoading: false });
      void loadListFields(rows);
    } catch (err) {
      set({ isLoading: false, error: errorMessage(err) });
    }
  },

  fetchGroups: async (vaultId) => {
    const vid = vaultId ?? useVaultStore.getState().currentVaultId;
    if (!vid) {
      set({ isLoading: false });
      return;
    }
    set({ isLoading: true, error: null });
    try {
      const rows = await listRows("groups", vid);
      const groups = rows.map((row) => ({
        id: row.id,
        name: row.name ?? "",
        parentId: row.parent_id ?? null,
        vaultId: row.vault_id,
        sortOrder: row.sort_order,
        createdAt: String(row.created_at),
      }));
      set({ groups, isLoading: false });
    } catch (err) {
      set({ isLoading: false, error: errorMessage(err) });
    }
  },

  createHost: async (host, opts) => {
    const vaultId = host.vaultId ?? useVaultStore.getState().currentVaultId;
    if (!vaultId) {
      set({ isLoading: false, error: "No vault selected" });
      return null;
    }
    set({ isLoading: true, error: null });
    try {
      const row = await upsertRow(
        "hosts",
        {
          id: host.id ?? newId(),
          vault_id: vaultId,
          name: host.name ?? "",
          os: host.os ?? null,
          auth_type: host.authType ?? "password",
          tags: JSON.stringify(host.tags ?? []),
          color: host.color ?? null,
          group_id: host.groupId ?? null,
          key_id: host.keyId ?? null,
          sort_order:
            host.sortOrder ??
            (() => {
              const groupHosts = get().hosts.filter(
                (h) => (h.groupId ?? null) === (host.groupId ?? null),
              );
              return groupHosts.length > 0
                ? Math.max(...groupHosts.map((h) => h.sortOrder)) + 1
                : 0;
            })(),
        },
        {
          plaintext: JSON.stringify(
            stripSshOnly({
              protocol: hostProtocol(host),
              ...(host.serial ? { serial: host.serial } : {}),
              address: host.address,
              port: host.port ?? null,
              // A Telnet login with no username auto-fills nothing.
              username:
                host.username ?? (hostProtocol(host) === "ssh" ? "root" : ""),
              password: host.password,
              identityId: host.identityId ?? null,
              jumpChain: host.jumpChain ?? null,
              proxy: host.proxy ?? null,
              keepaliveSecs: host.keepaliveSecs ?? null,
              forwardAgent: host.forwardAgent ?? null,
              env: host.env ?? [],
              startup: host.startup ?? null,
            }),
          ),
          recordType: "hosts",
        },
      );
      const created: Host = {
        id: row.id,
        name: row.name ?? "",
        address: "",
        port: null,
        username: undefined,
        groupId: host.groupId ?? null,
        tags: host.tags ?? [],
        color: host.color ?? "#64748b",
        os: host.os,
        sortOrder: host.sortOrder ?? 0,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        vaultId,
        authType: host.authType ?? "password",
        password: undefined,
        keyId: host.keyId ?? undefined,
        jumpChain: host.jumpChain ?? null,
        protocol: hostProtocol(host),
        serial: host.serial,
        data: row.data,
      };
      set({ hosts: [created, ...get().hosts], isLoading: false });
      if (opts?.probeOs !== false && created.protocol === "ssh")
        void probeHostOs(created.id);
      return created;
    } catch (err) {
      set({ isLoading: false, error: errorMessage(err) });
      return null;
    }
  },

  updateHost: (id, patch, opts) =>
    runSerial(`hosts:${id}`, async () => {
      set({ isLoading: true, error: null });
      try {
        const row = await getRow("hosts", id);
        if (!row) {
          set({ isLoading: false, error: "Host not found" });
          return false;
        }
        const existing = ((await decryptRowData(row.data)) ?? {}) as Record<
          string,
          unknown
        >;
        const sensitive: Record<string, unknown> = {};
        if (patch.address !== undefined) sensitive.address = patch.address;
        if (patch.port !== undefined) sensitive.port = patch.port;
        if (patch.username !== undefined) sensitive.username = patch.username;
        if (patch.password !== undefined) sensitive.password = patch.password;
        if (patch.identityId !== undefined)
          sensitive.identityId = patch.identityId;
        if (patch.proxy !== undefined) sensitive.proxy = patch.proxy;
        if (patch.jumpChain !== undefined) {
          sensitive.jumpChain = patch.jumpChain;
          // The chain replaces the legacy single jump host.
          delete existing.jumpHostId;
        }
        if (patch.keepaliveSecs !== undefined)
          sensitive.keepaliveSecs = patch.keepaliveSecs;
        if (patch.forwardAgent !== undefined)
          sensitive.forwardAgent = patch.forwardAgent;
        if (patch.env !== undefined) sensitive.env = patch.env;
        if (patch.startup !== undefined) sensitive.startup = patch.startup;
        if (patch.protocol !== undefined) sensitive.protocol = patch.protocol;
        if (patch.serial !== undefined) sensitive.serial = patch.serial;
        const payload = stripSshOnly({ ...existing, ...sensitive });
        const ssh = cleanProtocol(payload.protocol) === "ssh";
        const saved = await upsertRow(
          "hosts",
          {
            id: row.id,
            vault_id: row.vault_id,
            name: patch.name ?? row.name,
            os: patch.os !== undefined ? patch.os : (row.os ?? null),
            // passwordAuth: derived from the row read inside this queued save, so a
            // concurrent auth change can't be overwritten; a key in use stays in play.
            auth_type: !ssh
              ? payload.password
                ? "password"
                : "none"
              : opts?.passwordAuth
                ? row.auth_type === "key" || row.auth_type === "both"
                  ? "both"
                  : "password"
                : patch.authType !== undefined
                  ? patch.authType
                  : (row.auth_type ?? "password"),
            tags:
              patch.tags !== undefined
                ? JSON.stringify(patch.tags)
                : (row.tags ?? "[]"),
            color:
              patch.color !== undefined ? patch.color : (row.color ?? null),
            group_id:
              patch.groupId !== undefined
                ? patch.groupId
                : (row.group_id ?? null),
            key_id: !ssh
              ? null
              : patch.keyId !== undefined
                ? patch.keyId
                : (row.key_id ?? null),
            sort_order: patch.sortOrder ?? row.sort_order,
          },
          {
            plaintext: JSON.stringify(payload),
            recordType: "hosts",
          },
        );
        set({
          hosts: get().hosts.map((h) =>
            h.id === id
              ? {
                  ...h,
                  ...patch,
                  authType: (saved.auth_type ?? h.authType) as Host["authType"],
                  ...(ssh ? {} : { keyId: null }),
                  protocol: cleanProtocol(payload.protocol),
                  data: saved.data,
                }
              : h,
          ),
          isLoading: false,
        });
        if (ssh) void probeHostOs(id);
        // Telnet/Serial hosts aren't pinged; an old SSH result would read as current.
        else
          void import("@/stores/hosts/hostPingStore").then(
            ({ useHostPingStore }) => useHostPingStore.getState().clear(id),
          );
        return true;
      } catch (err) {
        set({ isLoading: false, error: errorMessage(err) });
        return false;
      }
    }),

  deleteHost: async (id) => {
    set({ isLoading: true, error: null });
    try {
      await deleteRow("hosts", id);
      set((s) => ({
        hosts: s.hosts.filter((h) => h.id !== id),
        selectedHost: s.selectedHost?.id === id ? null : s.selectedHost,
        isLoading: false,
      }));
    } catch (err) {
      set({ isLoading: false, error: errorMessage(err) });
    }
  },

  reorderHosts: async (orderedIds) => {
    const updates = orderedIds.map((id, i) => ({ id, sort_order: i }));
    try {
      await invoke("db_update_sort_orders", {
        table: "hosts",
        updates,
        deviceId: await getDeviceId(),
      });
      const vaultId = get().hosts.find((host) =>
        orderedIds.includes(host.id),
      )?.vaultId;
      if (vaultId && typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("shetu:local-mutation", {
            detail: { table: "hosts", vaultId },
          }),
        );
      }
    } catch (err) {
      console.error("[reorderHosts] IPC failed:", err);
    }
    set((s) => ({
      hosts: s.hosts.map((h) => ({
        ...h,
        sortOrder: orderedIds.indexOf(h.id),
      })),
    }));
  },

  selectHost: (host) => set({ selectedHost: host }),

  getDecryptedGroup: async (id) => {
    const row = await getRow("groups", id);
    if (!row) return null;
    const payload = ((await decryptRowData(row.data)) ?? {}) as Record<
      string,
      unknown
    >;
    return {
      id: row.id,
      name: row.name ?? "",
      parentId: row.parent_id ?? null,
      vaultId: row.vault_id,
      sortOrder: row.sort_order,
      createdAt: String(row.created_at),
      ...groupFieldsFromPayload(payload),
    };
  },

  getDecryptedHost: async (hostId) => {
    const cached = get().hosts.find((h) => h.id === hostId);
    if (cached?.data) {
      const payload = ((await decryptRowData(cached.data)) ??
        {}) as Partial<HostPayload>;
      return { ...cached, ...hostFieldsFromPayload(payload) };
    }
    const row = await getRow("hosts", hostId);
    if (!row) {
      return null;
    }
    return decryptHostRow(row);
  },

  updateHostOs: async (hostId, os) => {
    set({
      hosts: get().hosts.map((h) => (h.id === hostId ? { ...h, os } : h)),
    });
  },

  updateHostGroup: (hostId, groupId) =>
    runSerial(`hosts:${hostId}`, async () => {
      try {
        await invoke("db_update_host_group", {
          hostId,
          groupId,
          deviceId: await getDeviceId(),
        });
        const vaultId = get().hosts.find((host) => host.id === hostId)?.vaultId;
        if (vaultId && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("shetu:local-mutation", {
              detail: { table: "hosts", vaultId },
            }),
          );
        }
      } catch (err) {
        console.error("[updateHostGroup] IPC failed:", err);
      }
      set((s) => ({
        hosts: s.hosts.map((h) => (h.id === hostId ? { ...h, groupId } : h)),
      }));
    }),

  getCredentialsForHost: async (hostId) => {
    const cached = get().hosts.find((h) => h.id === hostId);
    let data = cached?.data;
    let authType = cached?.authType ?? "password";
    let keyId = cached?.keyId;
    if (data == null) {
      const row = await getRow("hosts", hostId);
      if (!row) {
        return { password: "", privateKey: "", passphrase: "" };
      }
      data = row.data;
      authType = (row.auth_type as Host["authType"]) ?? "password";
      keyId = row.key_id ?? undefined;
    }
    const payload = ((await decryptRowData(data)) ??
      {}) as Partial<HostPayload>;
    if (authType === "key" && keyId) {
      const keyCreds = await useKeyStore.getState().getCredentialsForKey(keyId);
      return { password: "", privateKey: keyCreds, passphrase: "" };
    }
    if (authType === "both" && keyId) {
      const keyCreds = await useKeyStore.getState().getCredentialsForKey(keyId);
      return {
        password: payload.password ?? "",
        privateKey: keyCreds,
        passphrase: "",
      };
    }
    return { password: payload.password ?? "", privateKey: "", passphrase: "" };
  },

  createGroup: async (group) => {
    const vaultId = group.vaultId ?? useVaultStore.getState().currentVaultId;
    if (!vaultId) {
      set({ isLoading: false, error: "No vault selected" });
      return null;
    }
    set({ isLoading: true, error: null });
    try {
      const row = await upsertRow(
        "groups",
        {
          id: newId(),
          vault_id: vaultId,
          name: group.name ?? "",
          parent_id: group.parentId ?? null,
          sort_order: group.sortOrder ?? 0,
        },
        {
          plaintext: JSON.stringify(definedFields(group)),
          recordType: "groups",
        },
      );
      const created: Group = {
        id: row.id,
        name: row.name ?? "",
        parentId: group.parentId ?? null,
        vaultId,
        sortOrder: group.sortOrder ?? 0,
        createdAt: String(row.created_at),
      };
      set({ groups: [created, ...get().groups], isLoading: false });
      return created;
    } catch (err) {
      set({ isLoading: false, error: errorMessage(err) });
      return null;
    }
  },

  updateGroup: (id, patch) =>
    runSerial(`groups:${id}`, async () => {
      set({ isLoading: true, error: null });
      try {
        const row = await getRow("groups", id);
        if (!row) {
          set({ isLoading: false, error: "Group not found" });
          return;
        }
        const fields = definedFields(patch);
        // Plain-column edits keep the stored ciphertext as is (no decrypt needed).
        const credentialsPatched = Object.keys(fields).length > 0;
        const existing = credentialsPatched
          ? (((await decryptRowData(row.data)) ?? {}) as Record<
              string,
              unknown
            >)
          : {};
        await upsertRow(
          "groups",
          {
            id: row.id,
            vault_id: row.vault_id,
            name: patch.name ?? row.name,
            parent_id:
              patch.parentId !== undefined
                ? patch.parentId
                : (row.parent_id ?? null),
            sort_order: patch.sortOrder ?? row.sort_order,
            ...(!credentialsPatched && { data: row.data }),
          },
          credentialsPatched
            ? {
                plaintext: JSON.stringify({ ...existing, ...fields }),
                recordType: "groups",
              }
            : undefined,
        );
        // Keep secrets out of the list state; they live only in the encrypted row.
        const { name, parentId, sortOrder } = patch;
        set({
          groups: get().groups.map((g) =>
            g.id === id
              ? {
                  ...g,
                  ...(name !== undefined && { name }),
                  ...(parentId !== undefined && { parentId }),
                  ...(sortOrder !== undefined && { sortOrder }),
                }
              : g,
          ),
          isLoading: false,
        });
      } catch (err) {
        set({ isLoading: false, error: errorMessage(err) });
      }
    }),

  deleteGroup: async (id) => {
    set({ isLoading: true, error: null });
    try {
      await deleteRow("groups", id);
      set((s) => ({
        groups: s.groups.filter((g) => g.id !== id),
        isLoading: false,
      }));
    } catch (err) {
      set({ isLoading: false, error: errorMessage(err) });
    }
  },

  clearError: () => set({ error: null }),
}));
