import { create } from "zustand";
import { type Host, hostProtocol, useHostStore } from "./hostStore";

export type PingStatus =
  | "pinging"
  | "reachable"
  | "unreachable"
  // Reached through a command proxy, which background checks never run.
  | "not_checked";

export interface PingState {
  status: PingStatus;
  latencyMs?: number;
  os?: string;
}

/** A host's ping result to show; none for Telnet/Serial, where a late SSH result is stale. */
export const pingOf = (
  pings: Record<string, PingState>,
  host: Pick<Host, "id" | "protocol">,
): PingState | undefined =>
  hostProtocol(host) === "ssh" ? pings[host.id] : undefined;

interface HostPingState {
  pings: Record<string, PingState>;
  ping: (hostId: string) => Promise<void>;
  clear: (hostId?: string) => void;
}

export const useHostPingStore = create<HostPingState>((set) => ({
  pings: {},
  ping: async (hostId) => {
    const host = useHostStore.getState().hosts.find((h) => h.id === hostId);
    // Telnet/Serial hosts have no SSH port to check.
    if (host?.protocol && host.protocol !== "ssh") return;
    set((s) => ({ pings: { ...s.pings, [hostId]: { status: "pinging" } } }));
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const hostOs = useHostStore
        .getState()
        .hosts.find((h) => h.id === hostId)?.os;
      const result = await invoke<{
        reachable: boolean;
        latency_ms: number | null;
        os: string | null;
        not_checked?: boolean;
      }>("ping_host_saved", { hostId, detectOs: !hostOs });
      if (result.not_checked) {
        set((s) => ({
          pings: { ...s.pings, [hostId]: { status: "not_checked" } },
        }));
      } else if (result.reachable) {
        if (result.os) {
          void useHostStore.getState().updateHostOs(hostId, result.os);
        }
        set((s) => ({
          pings: {
            ...s.pings,
            [hostId]: {
              status: "reachable",
              latencyMs: result.latency_ms ?? undefined,
              os: result.os ?? undefined,
            },
          },
        }));
      } else {
        set((s) => ({
          pings: { ...s.pings, [hostId]: { status: "unreachable" } },
        }));
      }
    } catch {
      set((s) => ({
        pings: { ...s.pings, [hostId]: { status: "unreachable" } },
      }));
    }
  },
  clear: (hostId) =>
    set((s) => {
      if (!hostId) return { pings: {} };
      const { [hostId]: _removed, ...rest } = s.pings;
      return { pings: rest };
    }),
}));
