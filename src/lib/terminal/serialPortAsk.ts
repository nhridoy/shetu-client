import { create } from "zustand";
import { useSettingsStore } from "@/stores/settings/settingsStore";

/** One of this computer's serial ports (Rust `serial_ports`). */
export type SerialPortView = { path: string; description?: string | null };

type SerialPortAsk = {
  id: number;
  host: string;
  ports: SerialPortView[];
  /** The port the host wanted, which this computer doesn't have. */
  missing?: string;
  /** Preselected in the dialog. */
  current?: string;
  resolve: (path: string | null) => void;
};

export const useSerialPortAsks = create<{ queue: SerialPortAsk[] }>(() => ({
  queue: [],
}));

let nextAskId = 0;

/** Asks which of this computer's ports a Serial host should use; null = cancelled. */
export function askSerialPort(
  host: string,
  ports: SerialPortView[],
  missing?: string,
  current?: string,
) {
  return new Promise<string | null>((resolve) =>
    useSerialPortAsks.setState((s) => ({
      queue: [
        ...s.queue,
        { id: ++nextAskId, host, ports, missing, current, resolve },
      ],
    })),
  );
}

export function answerSerialPort(path: string | null) {
  const [ask, ...rest] = useSerialPortAsks.getState().queue;
  useSerialPortAsks.setState({ queue: rest });
  ask?.resolve(path);
}

/** This device's own port for a Serial host, if one was picked here. */
export async function serialPortChoice(
  hostId: string,
): Promise<string | undefined> {
  // A restored tab connects at startup, before this device's settings may have loaded.
  await useSettingsStore.getState().whenLoaded();
  return useSettingsStore.getState().settings.serialPortChoices[hostId];
}

export async function rememberSerialPort(hostId: string, path: string) {
  await useSettingsStore.getState().whenLoaded();
  const { settings, updateSetting } = useSettingsStore.getState();
  return updateSetting("serialPortChoices", {
    ...settings.serialPortChoices,
    [hostId]: path,
  });
}

/** "Change serial port…": re-picks this device's port; the synced host keeps its own. */
export async function changeSerialPort(hostId: string, hostName: string) {
  const { invoke } = await import("@tauri-apps/api/core");
  const ports = await invoke<SerialPortView[]>("serial_ports").catch(
    () => [] as SerialPortView[],
  );
  const picked = await askSerialPort(
    hostName,
    ports,
    undefined,
    await serialPortChoice(hostId),
  );
  if (picked) await rememberSerialPort(hostId, picked);
}
