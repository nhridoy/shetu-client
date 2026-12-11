// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  report: vi.fn(async (_body: unknown) => {}),
  listRows: vi.fn(async (_t: string, vaultId: string) =>
    vaultId === "team-vault"
      ? [{ id: "web" }, { id: "db" }]
      : vaultId === "dev-vault"
        ? [{ id: "api" }]
        : [{ id: "mine" }],
  ),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    entries: async () => [],
    get: async () => undefined,
    set: async () => {},
    save: async () => {},
  }),
}));
vi.mock("@/lib/db/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db/db")>()),
  listRows: mocks.listRows,
}));
vi.mock("@/lib/api/teams", async (orig) => {
  const real = await orig<typeof import("@/lib/api/teams")>();
  return {
    ...real,
    teamsApi: { ...real.teamsApi, reportPresence: mocks.report },
  };
});

import { TeamApiError } from "@/lib/api/teams";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { useSyncStore } from "@/stores/sync/syncStore";
import { useSharedVaultStore } from "@/stores/teams/sharedVaultStore";
import {
  type LeafNode,
  type TerminalTab,
  useTerminalStore,
} from "@/stores/terminal/terminalStore";
import { useVaultStore } from "@/stores/vault/vaultStore";
import { startPresenceReporter } from "./presenceReporter";

const leaf = (id: string, hostId: string, connected = true): LeafNode =>
  ({
    type: "leaf",
    id,
    hostId,
    hostName: hostId,
    connectionStatus: connected ? "connected" : "disconnected",
  }) as LeafNode;

const tab = (...leaves: LeafNode[]): TerminalTab =>
  ({
    id: `t-${leaves[0].id}`,
    root:
      leaves.length === 1
        ? leaves[0]
        : { type: "split", id: "s", direction: "horizontal", children: leaves },
  }) as unknown as TerminalTab;

const setTabs = (...tabs: TerminalTab[]) => useTerminalStore.setState({ tabs });

/** Lets the debounce fire and the async host lookups settle. */
const flush = async () => {
  await vi.advanceTimersByTimeAsync(1500);
};

let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  mocks.report.mockReset().mockResolvedValue(undefined);
  mocks.listRows.mockClear();
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, sharePresence: true },
  }));
  // The Teams page shows one team; the reporter must not depend on which.
  useSharedVaultStore.setState({ sharedVaults: [] } as never);
  useVaultStore.setState({
    vaults: [
      { id: "team-vault", name: "Ops", kind: "team" },
      { id: "dev-vault", name: "Dev", kind: "team" },
      { id: "personal", name: "Mine", kind: "personal" },
    ],
  } as never);
  setTabs();
  useSyncStore.setState({ live: true });
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("presence reporter", () => {
  it("reports connected hosts in shared vaults only", async () => {
    setTabs(tab(leaf("p1", "web"), leaf("p2", "mine"), leaf("p3", "local_1")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [{ vault_id: "team-vault", item_id: "web" }],
    });
  });

  it("reports hosts from every team's vaults, whichever team is shown", async () => {
    setTabs(tab(leaf("p1", "web"), leaf("p2", "api")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [
        { vault_id: "dev-vault", item_id: "api" },
        { vault_id: "team-vault", item_id: "web" },
      ],
    });
  });

  it("repeats the report every few minutes in case the server lost it", async () => {
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.report).toHaveBeenCalledTimes(2);
  });

  it("ignores panes that aren't connected", async () => {
    setTabs(tab(leaf("p1", "web", false)));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({ visible: true, hosts: [] });
  });

  it("sends one report for a burst of changes, none when nothing changed", async () => {
    stop = startPresenceReporter();
    await flush();
    mocks.report.mockClear();
    setTabs(tab(leaf("p1", "web")));
    setTabs(tab(leaf("p1", "web")), tab(leaf("p2", "db")));
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [
        { vault_id: "team-vault", item_id: "db" },
        { vault_id: "team-vault", item_id: "web" },
      ],
    });
    // Same connected set, different tab object: nothing to send.
    setTabs(tab(leaf("p2", "db")), tab(leaf("p1", "web")));
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
  });

  it("reports hidden with no hosts when sharing is off", async () => {
    setTabs(tab(leaf("p1", "web")));
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, sharePresence: false },
    }));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: false,
      hosts: [],
    });
    expect(mocks.listRows).not.toHaveBeenCalled();
  });

  it("waits for the live connection and resends on every reconnect", async () => {
    useSyncStore.setState({ live: false });
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).not.toHaveBeenCalled();
    useSyncStore.setState({ live: true });
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
    useSyncStore.setState({ live: false });
    useSyncStore.setState({ live: true });
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(2);
  });

  it("stops for the session on a server without presence", async () => {
    mocks.report.mockRejectedValue(new TeamApiError(404, "NOT_FOUND", "x"));
    stop = startPresenceReporter();
    await flush();
    setTabs(tab(leaf("p1", "web")));
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
  });

  it("retries after a failed report on the next change", async () => {
    mocks.report.mockRejectedValueOnce(new Error("offline"));
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    setTabs(tab(leaf("p1", "web")), tab(leaf("p2", "db")));
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(2);
  });

  it("stops reporting once stopped", async () => {
    stop = startPresenceReporter();
    await flush();
    stop();
    mocks.report.mockClear();
    setTabs(tab(leaf("p1", "web")));
    await flush();
    expect(mocks.report).not.toHaveBeenCalled();
  });
});
