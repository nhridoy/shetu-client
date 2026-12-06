import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    entries: async () => [],
    set: async () => {},
    save: async () => {},
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import {
  answerSerialPort,
  askSerialPort,
  rememberSerialPort,
  serialPortChoice,
  useSerialPortAsks,
} from "./serialPortAsk";

beforeAll(() => useSettingsStore.getState().initSettings());

describe("serial port choice", () => {
  it("remembers a port on this device only", async () => {
    await rememberSerialPort("h1", "/dev/ttyACM0");
    expect(useSettingsStore.getState().settings.serialPortChoices).toEqual({
      h1: "/dev/ttyACM0",
    });
    expect(await serialPortChoice("h1")).toBe("/dev/ttyACM0");
    expect(await serialPortChoice("h2")).toBeUndefined();
  });

  it("waits for this device's settings before reading its port", async () => {
    let done = () => {};
    const real = useSettingsStore.getState().whenLoaded;
    useSettingsStore.setState({
      whenLoaded: () => new Promise<void>((r) => (done = r)),
    });
    const pending = serialPortChoice("h9");
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, serialPortChoices: { h9: "/dev/ttyS9" } },
    }));
    done();
    expect(await pending).toBe("/dev/ttyS9");
    useSettingsStore.setState({ whenLoaded: real });
  });

  it("asks once and resolves with the answer", async () => {
    const answer = askSerialPort("console", [], "/dev/ttyUSB0");
    expect(useSerialPortAsks.getState().queue[0]).toMatchObject({
      host: "console",
      missing: "/dev/ttyUSB0",
    });
    answerSerialPort("COM3");
    expect(await answer).toBe("COM3");
    expect(useSerialPortAsks.getState().queue).toEqual([]);
  });
});
