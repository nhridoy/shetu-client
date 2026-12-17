import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInstalledCommands } from "./installedCommands";

const settle = () => new Promise((r) => setTimeout(r));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("installed commands", () => {
  it("lists once, then serves the names and says they arrived", async () => {
    const list = vi.fn(() => Promise.resolve(["claude", "cargo"]));
    const installed = createInstalledCommands(list);
    const changed = vi.fn();
    installed.onChange(changed);
    expect(installed.names()).toEqual([]);
    expect(installed.names()).toEqual([]);
    await settle();
    expect(installed.names()).toEqual(["claude", "cargo"]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("starts no second listing while one is still running", async () => {
    let finish: (names: string[]) => void = () => {};
    const list = vi.fn(() => new Promise<string[]>((r) => (finish = r)));
    const installed = createInstalledCommands(list);
    installed.names();
    vi.advanceTimersByTime(120_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(1);
    finish(["claude"]);
    await settle();
    vi.advanceTimersByTime(60_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("lists again after a minute, serving the old names meanwhile", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(["claude"])
      .mockResolvedValueOnce(["claude", "kubectl"]);
    const installed = createInstalledCommands(list);
    installed.names();
    await settle();
    vi.advanceTimersByTime(59_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(installed.names()).toEqual(["claude"]);
    await settle();
    expect(installed.names()).toEqual(["claude", "kubectl"]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("waits as long as it's told between listings", async () => {
    const list = vi.fn(() => Promise.resolve(["claude"]));
    const installed = createInstalledCommands(list, 600_000);
    installed.names();
    await settle();
    vi.advanceTimersByTime(300_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("waits twice as long after each failed listing", async () => {
    const list = vi.fn(() => Promise.reject(new Error("timed out")));
    const installed = createInstalledCommands(list);
    installed.names();
    await settle();
    vi.advanceTimersByTime(60_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(2);
    await settle();
    vi.advanceTimersByTime(200_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(40_000);
    installed.names();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("keeps the old names when listing again fails, and waits before retrying", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(["claude"])
      .mockRejectedValueOnce(new Error("gone"));
    const installed = createInstalledCommands(list);
    installed.names();
    await settle();
    vi.advanceTimersByTime(61_000);
    installed.names();
    await settle();
    expect(installed.names()).toEqual(["claude"]);
    expect(list).toHaveBeenCalledTimes(2);
  });
});
