// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const rows = async (_t: string, vaultId: string) =>
    vaultId === "team-vault"
      ? [{ id: "web" }, { id: "db" }, { id: "tty" }]
      : vaultId === "dev-vault"
        ? [{ id: "api" }]
        : [{ id: "mine" }];
  return {
    invoke: vi.fn(),
    report: vi.fn(async (_body: unknown) => {}),
    rows,
    listRows: vi.fn(rows),
    // Pane id → the protocol its session resolved when it connected.
    kinds: {} as Record<string, string>,
  };
});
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
vi.mock("@/lib/terminal/sessionManager", () => ({
  getSession: (paneId: string) =>
    mocks.kinds[paneId]
      ? { params: { connectionType: mocks.kinds[paneId] } }
      : undefined,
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

const leaf = (
  id: string,
  hostId: string,
  connected = true,
  connectionType?: LeafNode["connectionType"],
): LeafNode =>
  ({
    type: "leaf",
    id,
    hostId,
    hostName: hostId,
    connectionType,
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
  mocks.listRows.mockReset().mockImplementation(mocks.rows);
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, sharePresence: true },
    whenLoaded: async () => {},
  }));
  mocks.kinds = {};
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

  it("waits for saved settings before the first report", async () => {
    let loaded: () => void = () => {};
    useSettingsStore.setState({
      whenLoaded: () =>
        new Promise<void>((r) => {
          loaded = r;
        }),
    });
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).not.toHaveBeenCalled();
    // The saved value turns sharing off before anything was sent.
    useSettingsStore.setState((st) => ({
      settings: { ...st.settings, sharePresence: false },
    }));
    loaded();
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(1);
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: false,
      hosts: [],
    });
  });

  it("never reports serial sessions", async () => {
    // p2's pane doesn't say; its session resolved serial when it connected.
    mocks.kinds = { p2: "serial", p3: "ssh" };
    setTabs(
      tab(
        leaf("p1", "web", true, "serial"),
        leaf("p2", "tty"),
        leaf("p3", "db"),
      ),
    );
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [{ vault_id: "team-vault", item_id: "db" }],
    });
  });

  it("sends nothing rather than a partial host list, then retries", async () => {
    mocks.listRows.mockImplementation(async (t: string, vaultId: string) => {
      if (vaultId === "dev-vault") throw new Error("locked");
      return mocks.rows(t, vaultId);
    });
    setTabs(tab(leaf("p1", "web"), leaf("p2", "api")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).not.toHaveBeenCalled();
    mocks.listRows.mockImplementation(mocks.rows);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.report).toHaveBeenCalledTimes(1);
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [
        { vault_id: "dev-vault", item_id: "api" },
        { vault_id: "team-vault", item_id: "web" },
      ],
    });
  });

  it("retries a failed report without waiting for a change", async () => {
    mocks.report.mockRejectedValueOnce(new Error("offline"));
    useSettingsStore.setState((st) => ({
      settings: { ...st.settings, sharePresence: false },
    }));
    stop = startPresenceReporter();
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.report).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry a report the server refused", async () => {
    mocks.report.mockRejectedValue(
      new TeamApiError(400, "DEVICE_REQUIRED", "x"),
    );
    stop = startPresenceReporter();
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.report).toHaveBeenCalledTimes(1);
  });

  it("resends after a reconnect even if an older report finishes later", async () => {
    let finish: () => void = () => {};
    mocks.report.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    stop = startPresenceReporter();
    await flush();
    useSyncStore.setState({ live: false });
    useSyncStore.setState({ live: true });
    finish();
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(2);
  });

  it("reports again after a sync changes which hosts are shared", async () => {
    mocks.listRows.mockImplementation(async (t: string, vaultId: string) =>
      vaultId === "team-vault" ? [] : mocks.rows(t, vaultId),
    );
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({ visible: true, hosts: [] });
    // Sync brings the host into the team vault while the pane stays connected.
    mocks.listRows.mockImplementation(mocks.rows);
    useSyncStore.setState({ lastSyncAt: "2026-12-11T10:00:00Z" });
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [{ vault_id: "team-vault", item_id: "web" }],
    });
  });

  it("goes by the session's protocol even after the saved host is edited", async () => {
    // "tty" connected as serial, then was edited to SSH while still connected.
    mocks.kinds = { p1: "serial", p2: "ssh" };
    setTabs(tab(leaf("p1", "tty"), leaf("p2", "web")));
    stop = startPresenceReporter();
    await flush();
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: true,
      hosts: [{ vault_id: "team-vault", item_id: "web" }],
    });
  });

  it("sends nothing visible once sharing is turned off mid-report", async () => {
    let rowsReady: () => void = () => {};
    mocks.listRows.mockImplementation(
      (t: string, vaultId: string) =>
        new Promise((r) => {
          rowsReady = () => r(mocks.rows(t, vaultId));
        }),
    );
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    useSettingsStore.setState((st) => ({
      settings: { ...st.settings, sharePresence: false },
    }));
    mocks.listRows.mockImplementation(mocks.rows);
    rowsReady();
    await flush();
    expect(mocks.report).toHaveBeenCalled();
    for (const [body] of mocks.report.mock.calls)
      expect(body).toEqual({ visible: false, hosts: [] });
  });

  it("hides again after a report whose outcome is unknown", async () => {
    const off = () =>
      useSettingsStore.setState((st) => ({
        settings: { ...st.settings, sharePresence: false },
      }));
    off();
    setTabs(tab(leaf("p1", "web")));
    stop = startPresenceReporter();
    await flush();
    // The server may have applied this one even though the reply was lost.
    mocks.report.mockRejectedValueOnce(new Error("connection reset"));
    useSettingsStore.setState((st) => ({
      settings: { ...st.settings, sharePresence: true },
    }));
    await flush();
    off();
    await flush();
    expect(mocks.report).toHaveBeenCalledTimes(3);
    expect(mocks.report).toHaveBeenLastCalledWith({
      visible: false,
      hosts: [],
    });
  });
});
