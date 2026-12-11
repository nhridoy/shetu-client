import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { authApi } from "@/lib/api/auth";
import type { SyncRow } from "@/lib/db/db";
import { deleteRow, listRows, upsertRow } from "@/lib/db/db";
import { useAuthStore } from "@/stores/auth/authStore";

export const VAULT_KIND_PERSONAL = "personal";
export const VAULT_KIND_TEAM = "team";

interface VaultItem {
  id: string;
  name: string;
  description?: string;
  kind?: string;
  isDefault?: boolean;
  isSystem?: boolean;
  isShared?: boolean;
  accessState?: string;
  createdAt: string;
  updatedAt: string;
}

interface VaultDecryptedData {
  hosts?: unknown[];
  keys?: unknown[];
  snippets?: unknown[];
  groups?: unknown[];
  history?: unknown[];
}

interface VaultState {
  vaults: VaultItem[];
  currentVaultId: string | null;
  decryptedData: VaultDecryptedData | null;
  isLoading: boolean;
  error: string | null;

  fetchVaults: () => Promise<void>;
  createVault: (
    name: string,
    kind: string,
    description?: string,
  ) => Promise<void>;
  updateVault: (id: string, vault: Partial<VaultItem>) => Promise<void>;
  deleteVault: (id: string) => Promise<void>;
  switchVault: (vaultId: string) => Promise<void>;
  clearError: () => void;
}

// Refreshes overlap (sync, team sync, unlock); only the newest may set the list.
let fetchGeneration = 0;
// Superseded refreshes resolve when the newest one does, so callers read the list it set.
const waitingForNewest: (() => void)[] = [];
let settledGeneration = 0;

function getUserId(): string {
  return useAuthStore.getState().user?.id ?? "";
}

function toVaultItem(row: SyncRow): VaultItem {
  // Only the server-seeded default vault (is_default=true, populated via sync)
  // is the system/default vault. App-created vaults always have is_default=false.
  const isSystem = Boolean(row.is_default);
  return {
    id: row.id,
    name: row.name ?? "",
    kind: row.kind ?? undefined,
    isDefault: isSystem,
    isSystem,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function vaultRow(name: string, kind: string) {
  return {
    id: crypto.randomUUID(),
    vault_id: "",
    name,
    owner_id: getUserId(),
    kind,
    sort_order: 0,
    is_default: 0,
  };
}

export const useVaultStore = create<VaultState>((set, get) => ({
  vaults: [],
  currentVaultId: null,
  decryptedData: null,
  isLoading: false,
  error: null,

  fetchVaults: async () => {
    const generation = ++fetchGeneration;
    set({ isLoading: true, error: null });
    try {
      // Vaults are per-user rows; the vault_id arg is ignored for them.
      const rows = await listRows("vaults", "");
      if (!rows.some((row) => Boolean(row.is_default))) {
        try {
          // Signup seeds this vault on the server. Until general sync exists,
          // mirror its canonical ID locally rather than creating a second vault.
          const serverVault = await authApi.fetchDefaultVault();
          if (!rows.some((row) => row.id === serverVault.id)) {
            const mirrored = await upsertRow("vaults", {
              id: serverVault.id,
              vault_id: "",
              owner_id: serverVault.owner_id,
              name: serverVault.name,
              kind: serverVault.kind,
              sort_order: serverVault.sort_order,
              is_default: serverVault.is_default ? 1 : 0,
              data: "{}",
            });
            rows.push(mirrored);
          }
        } catch (error) {
          if (rows.length === 0) throw error;
          set({
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const listed = await Promise.all(
        rows.map(async (row) => {
          const isShared = await invoke<boolean>("is_team_vault", {
            vaultId: row.id,
          });
          const status = isShared
            ? await invoke<{ state: string }>("team_vault_recovery_status", {
                vaultId: row.id,
                accountId: getUserId(),
              })
            : null;
          return { ...toVaultItem(row), isShared, accessState: status?.state };
        }),
      );
      // A team policy (e.g. required two-factor) holds back its data: hidden, kept, not synced.
      const vaults = listed.filter((vault) => vault.accessState !== "blocked");
      if (generation !== fetchGeneration) {
        if (settledGeneration === fetchGeneration) return;
        return new Promise((resolve) => waitingForNewest.push(resolve));
      }
      const current = get().currentVaultId;
      const selected =
        vaults.find((vault) => vault.id === current) ??
        vaults.find((vault) => vault.isDefault) ??
        vaults[0];
      set({ vaults, currentVaultId: selected?.id ?? null, isLoading: false });
    } catch (error) {
      set({ error: (error as Error).message, isLoading: false });
    } finally {
      if (generation === fetchGeneration) {
        settledGeneration = generation;
        for (const resolve of waitingForNewest.splice(0)) resolve();
      }
    }
  },

  createVault: async (name, kind, description) => {
    if (kind !== VAULT_KIND_PERSONAL)
      throw new Error("Create shared vaults from the Teams page.");
    set({ isLoading: true, error: null });
    try {
      const row = vaultRow(name, kind);
      const saved = await upsertRow("vaults", row, {
        plaintext: "{}",
        recordType: "vaults",
      });
      const vault = { ...toVaultItem(saved), description };
      set({ vaults: [...get().vaults, vault], isLoading: false });
      set({ currentVaultId: vault.id });
    } catch (error) {
      set({ isLoading: false });
      throw error;
    }
  },

  updateVault: async (id, vault) => {
    if (await invoke<boolean>("is_team_vault", { vaultId: id }))
      throw new Error("Shared vaults must be managed from the Teams page.");
    set({ isLoading: true, error: null });
    try {
      const existing = get().vaults.find((v) => v.id === id);
      if (!existing) {
        set({ isLoading: false });
        return;
      }
      const saved = await upsertRow(
        "vaults",
        {
          id,
          vault_id: "",
          name: vault.name ?? existing.name,
          owner_id: getUserId(),
          kind: existing.kind ?? VAULT_KIND_PERSONAL,
          sort_order: 0,
          is_default: existing.isDefault ? 1 : 0,
        },
        { plaintext: "{}", recordType: "vaults" },
      );
      const updated = {
        ...toVaultItem(saved),
        description: vault.description ?? existing.description,
      };
      set({
        vaults: get().vaults.map((v) => (v.id === id ? updated : v)),
        isLoading: false,
      });
    } catch (error) {
      set({ error: (error as Error).message, isLoading: false });
      throw error;
    }
  },

  deleteVault: async (id) => {
    if (await invoke<boolean>("is_team_vault", { vaultId: id })) {
      throw new Error("Shared vaults must be managed from the Teams page.");
    }
    set({ isLoading: true, error: null });
    try {
      await deleteRow("vaults", id);
      const { vaults, currentVaultId } = get();
      const newVaults = vaults.filter((v) => v.id !== id);
      let newCurrentVaultId = currentVaultId;

      if (currentVaultId === id) {
        newCurrentVaultId = newVaults[0]?.id ?? null;
      }

      set({
        vaults: newVaults,
        currentVaultId: newCurrentVaultId,
        isLoading: false,
      });
    } catch (error) {
      set({ error: (error as Error).message, isLoading: false });
    }
  },

  switchVault: async (vaultId) => {
    // A picker can hold an id across a confirm dialog while a refresh hides that vault.
    if (!get().vaults.some((vault) => vault.id === vaultId)) return;
    set({
      currentVaultId: vaultId,
      decryptedData: null,
      error: null,
    });
  },

  clearError: () => set({ error: null }),
}));
