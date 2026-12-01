import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { useHostStore } from "@/stores/hosts/hostStore";
import { useSettingsStore } from "@/stores/settings/settingsStore";

/** The first hop's proxy, as Rust resolves it for a connect. */
interface ProxyInfo {
  id: string;
  name: string;
  kind: "socks5" | "http" | "command";
  command: string | null;
}

interface Ask {
  host: string;
  proxy: string;
  command: string;
  resolve: (allowed: boolean) => void;
}

/** Pending "Run a proxy command?" questions, shown one at a time by ProxyCommandDialog. */
export const useProxyCommandAsks = create<{ queue: Ask[] }>(() => ({
  queue: [],
}));

export function answerProxyCommand(allowed: boolean) {
  const [ask, ...rest] = useProxyCommandAsks.getState().queue;
  useProxyCommandAsks.setState({ queue: rest });
  ask?.resolve(allowed);
}

// Panes opening together for one host share a single question.
const asking = new Map<string, Promise<boolean>>();

async function askAndRecord(
  hostId: string,
  proxy: ProxyInfo & { command: string },
): Promise<boolean> {
  const host =
    useHostStore.getState().hosts.find((h) => h.id === hostId)?.name ?? hostId;
  const allowed = await new Promise<boolean>((resolve) =>
    useProxyCommandAsks.setState((s) => ({
      queue: [
        ...s.queue,
        { host, proxy: proxy.name, command: proxy.command, resolve },
      ],
    })),
  );
  if (allowed) {
    const { settings, updateSetting } = useSettingsStore.getState();
    // Recorded (and pushed to Rust) before the connect starts.
    await updateSetting("proxyCommandApprovals", {
      ...settings.proxyCommandApprovals,
      [proxy.id]: proxy.command,
    });
  }
  return allowed;
}

/** False only when the host's route runs a command this device hasn't approved and the user
 * says no. Rust checks the approval again on every connect. */
export async function proxyCommandAllowed(hostId: string): Promise<boolean> {
  let proxy: ProxyInfo | null;
  try {
    proxy = await invoke<ProxyInfo | null>("effective_proxy_for_host", {
      hostId,
    });
  } catch {
    return true; // the connect itself reports why the route can't be used
  }
  if (proxy?.kind !== "command" || !proxy.command) return true;
  await useSettingsStore.getState().whenLoaded();
  const approved =
    useSettingsStore.getState().settings.proxyCommandApprovals[proxy.id];
  if (approved === proxy.command) return true;
  const key = `${hostId}\n${proxy.id}\n${proxy.command}`;
  let pending = asking.get(key);
  if (!pending) {
    pending = askAndRecord(hostId, {
      ...proxy,
      command: proxy.command,
    }).finally(() => asking.delete(key));
    asking.set(key, pending);
  }
  return pending;
}
