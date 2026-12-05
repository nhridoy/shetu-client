import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { getDeviceId } from "@/lib/common/device";
import type { SyncRow } from "@/lib/db/db";
import { deleteRow, listRows, notifyLocalMutation } from "@/lib/db/db";
import { useVaultStore } from "@/stores/vault/vaultStore";

/** List entry: plaintext columns only. The password never lives in store state. */
export interface SavedProxy {
  id: string;
  name: string;
  vaultId: string;
  sortOrder: number;
  createdAt: string;
}

export type ProxyKind = "socks5" | "http" | "command";

/** What the edit form may see of a saved proxy. */
export interface ProxyView {
  kind: ProxyKind;
  host: string;
  port: number;
  username: string;
  hasPassword: boolean;
  command: string;
}

/** `""` keeps a stored value, `null` clears it. */
export type ProxyPatch = Record<string, string | number | null | undefined>;

interface ProxyState {
  proxies: SavedProxy[];
  isLoading: boolean;
  error: string | null;
  fetchProxies: (vaultId?: string) => Promise<void>;
  getDecryptedProxy: (id: string) => Promise<ProxyView | null>;
  saveProxy: (p: {
    id?: string;
    vaultId: string;
    name: string;
    patch: ProxyPatch;
  }) => Promise<string | null>;
  deleteProxy: (id: string) => Promise<void>;
  proxyUsage: (
    id: string,
    vaultId: string,
  ) => Promise<{ hosts: number; groups: number }>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fromRow(row: SyncRow): SavedProxy {
  return {
    id: row.id,
    name: row.name ?? "",
    vaultId: row.vault_id,
    sortOrder: row.sort_order ?? 0,
    createdAt: String(row.created_at),
  };
}

// Only the latest list request may publish (vault switches, sync refreshes).
let fetchGeneration = 0;
const stale = (generation: number, vaultId: string) =>
  generation !== fetchGeneration ||
  vaultId !== useVaultStore.getState().currentVaultId;

export const useProxyStore = create<ProxyState>((set, get) => ({
  proxies: [],
  isLoading: false,
  error: null,

  fetchProxies: async (vaultId) => {
    const vid = vaultId ?? useVaultStore.getState().currentVaultId;
    if (!vid) return;
    const generation = ++fetchGeneration;
    set({ isLoading: true, error: null });
    try {
      const rows = await listRows("proxies", vid);
      if (stale(generation, vid)) return;
      set({ proxies: rows.map(fromRow), isLoading: false });
    } catch (err) {
      if (stale(generation, vid)) return;
      set({ isLoading: false, error: errorMessage(err) });
    }
  },

  getDecryptedProxy: (id) => invoke<ProxyView | null>("proxy_view", { id }),

  // Rust merges the patch, validates and encrypts; the password never comes back.
  saveProxy: async ({ id, vaultId, name, patch }) => {
    try {
      const saved = await invoke<SyncRow>("proxy_save", {
        id: id ?? null,
        vaultId,
        name,
        patch,
        deviceId: await getDeviceId(),
      });
      notifyLocalMutation("proxies", saved.vault_id);
      const entry = fromRow(saved);
      const listed = get().proxies.some((p) => p.id === entry.id);
      set({
        proxies: listed
          ? get().proxies.map((p) => (p.id === entry.id ? entry : p))
          : [...get().proxies, entry],
        error: null,
      });
      return entry.id;
    } catch (err) {
      set({ error: errorMessage(err) });
      return null;
    }
  },

  deleteProxy: async (id) => {
    try {
      await deleteRow("proxies", id);
      set({ proxies: get().proxies.filter((p) => p.id !== id), error: null });
    } catch (err) {
      set({ error: errorMessage(err) });
    }
  },

  proxyUsage: (id, vaultId) =>
    invoke<{ hosts: number; groups: number }>("proxy_usage", {
      proxyId: id,
      vaultId,
    }),
}));
