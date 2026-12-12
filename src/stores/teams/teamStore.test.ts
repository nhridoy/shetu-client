import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/teams", () => ({
  teamsApi: {
    listTeams: vi.fn(),
    createTeam: vi.fn(),
    listMembers: vi.fn(),
    setRequireTwoFactor: vi.fn(),
    setAllowedIps: vi.fn(),
    setGuardRails: vi.fn(),
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: {
    getState: () => ({
      user: { id: "account-1" },
      retryServerSession: vi.fn().mockResolvedValue("connected"),
    }),
  },
}));

import { invoke } from "@tauri-apps/api/core";
import { teamsApi } from "@/lib/api/teams";
import { useTeamStore } from "./teamStore";

beforeEach(() => {
  vi.mocked(teamsApi.listTeams).mockReset();
  vi.mocked(teamsApi.createTeam).mockReset();
  vi.mocked(invoke).mockReset();
  useTeamStore.setState({
    teams: [],
    selectedTeam: null,
    error: null,
    isLoading: false,
  });
});

describe("team store", () => {
  it("maps_owner_deletion_date", async () => {
    const row = {
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced",
      syncError: null,
    };
    vi.mocked(invoke).mockResolvedValue([
      { ...row, id: "a", ownerDeletionScheduledFor: "2026-12-13T00:00:00Z" },
      { ...row, id: "b", ownerDeletionScheduledFor: "" },
    ]);
    await useTeamStore.getState().fetchTeams();
    const [a, b] = useTeamStore.getState().teams;
    expect(a.ownerDeletionScheduledFor).toBe("2026-12-13T00:00:00Z");
    expect(b.ownerDeletionScheduledFor).toBeUndefined();
  });

  it("maps the two-factor rule and the blocked reason", async () => {
    const row = {
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced",
      syncError: null,
    };
    vi.mocked(invoke).mockResolvedValue([
      {
        ...row,
        id: "a",
        requireTwoFactor: true,
        blocked: "two_factor_required",
      },
      { ...row, id: "b", requireTwoFactor: false, blocked: "" },
    ]);
    await useTeamStore.getState().fetchTeams();
    const [a, b] = useTeamStore.getState().teams;
    expect([a.requireTwoFactor, a.blocked]).toEqual([
      true,
      "two_factor_required",
    ]);
    expect([b.requireTwoFactor, b.blocked]).toEqual([false, undefined]);
  });

  it("maps the allowed address list, dropping blanks", async () => {
    const row = {
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced",
      syncError: null,
    };
    vi.mocked(invoke).mockResolvedValue([
      { ...row, id: "a", allowedIps: "10.0.0.0/8\n203.0.113.5/32" },
      { ...row, id: "b", allowedIps: "" },
    ]);
    await useTeamStore.getState().fetchTeams();
    const [a, b] = useTeamStore.getState().teams;
    expect(a.allowedIps).toEqual(["10.0.0.0/8", "203.0.113.5/32"]);
    expect(b.allowedIps).toEqual([]);
  });

  it("maps the guard rails", async () => {
    const row = {
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced",
      syncError: null,
    };
    vi.mocked(invoke).mockResolvedValue([
      {
        ...row,
        id: "a",
        keysOnly: true,
        requireJumpHost: true,
        blockExport: true,
        restrictForwards: true,
        forwardAllowList: "db:5432\n10.0.0.7:*",
      },
      { ...row, id: "b" },
    ]);
    await useTeamStore.getState().fetchTeams();
    const [a, b] = useTeamStore.getState().teams;
    expect(a.guardRails).toEqual({
      keysOnly: true,
      requireJumpHost: true,
      blockExport: true,
      restrictForwards: true,
      forwardAllowList: ["db:5432", "10.0.0.7:*"],
    });
    expect(b.guardRails).toEqual({
      keysOnly: false,
      requireJumpHost: false,
      blockExport: false,
      restrictForwards: false,
      forwardAllowList: [],
    });
  });

  it("saves guard rails through the server and shows them at once", async () => {
    vi.mocked(teamsApi.setGuardRails).mockResolvedValue({} as never);
    const team = {
      id: "t1",
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced" as const,
    };
    useTeamStore.setState({ teams: [team], selectedTeam: team });
    await useTeamStore.getState().setGuardRails("t1", { keysOnly: true });
    expect(teamsApi.setGuardRails).toHaveBeenCalledWith("t1", {
      keysOnly: true,
    });
    expect(useTeamStore.getState().teams[0].guardRails?.keysOnly).toBe(true);
    // A list sent alone turns the limit on, as on the server.
    await useTeamStore
      .getState()
      .setGuardRails("t1", { forwardAllowList: ["db:5432"] });
    expect(useTeamStore.getState().selectedTeam?.guardRails).toMatchObject({
      keysOnly: true,
      restrictForwards: true,
      forwardAllowList: ["db:5432"],
    });
  });

  it("saves the address list through the server and shows it at once", async () => {
    vi.mocked(teamsApi.setAllowedIps).mockResolvedValue({} as never);
    const team = {
      id: "t1",
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced" as const,
    };
    useTeamStore.setState({ teams: [team], selectedTeam: team });
    await useTeamStore.getState().setAllowedIps("t1", ["10.0.0.0/8"]);
    expect(teamsApi.setAllowedIps).toHaveBeenCalledWith("t1", ["10.0.0.0/8"]);
    expect(useTeamStore.getState().teams[0].allowedIps).toEqual(["10.0.0.0/8"]);
    expect(useTeamStore.getState().selectedTeam?.allowedIps).toEqual([
      "10.0.0.0/8",
    ]);
  });

  it("a team read that started before a save can't bring back the old list", async () => {
    vi.mocked(teamsApi.setAllowedIps).mockResolvedValue({} as never);
    let release: (rows: unknown) => void = () => {};
    vi.mocked(invoke).mockImplementation(((cmd: string) =>
      cmd === "local_teams"
        ? new Promise((r) => {
            release = r;
          })
        : Promise.resolve(true)) as never);
    const team = {
      id: "t1",
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced" as const,
    };
    useTeamStore.setState({ teams: [team], selectedTeam: team });
    const read = useTeamStore.getState().fetchTeams();
    await vi.waitFor(() =>
      expect(
        vi.mocked(invoke).mock.calls.some((c) => c[0] === "local_teams"),
      ).toBe(true),
    );
    await useTeamStore.getState().setAllowedIps("t1", ["10.0.0.0/8"]);
    release([{ ...team, syncError: null, allowedIps: "" }]);
    await read;
    expect(useTeamStore.getState().teams[0].allowedIps).toEqual(["10.0.0.0/8"]);
    expect(useTeamStore.getState().isLoading).toBe(false);
  });

  it("turns the two-factor rule on through the server and shows it at once", async () => {
    vi.mocked(teamsApi.setRequireTwoFactor).mockResolvedValue({} as never);
    const team = {
      id: "t1",
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced" as const,
    };
    useTeamStore.setState({ teams: [team], selectedTeam: team });
    await useTeamStore.getState().setRequireTwoFactor("t1", true);
    expect(teamsApi.setRequireTwoFactor).toHaveBeenCalledWith("t1", true);
    expect(useTeamStore.getState().teams[0].requireTwoFactor).toBe(true);
    expect(useTeamStore.getState().selectedTeam?.requireTwoFactor).toBe(true);
  });

  it("leaves the rule unchanged when the server refuses", async () => {
    vi.mocked(teamsApi.setRequireTwoFactor).mockRejectedValue(new Error("409"));
    const team = {
      id: "t1",
      name: "Ops",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced" as const,
    };
    useTeamStore.setState({ teams: [team], selectedTeam: team });
    await expect(
      useTeamStore.getState().setRequireTwoFactor("t1", true),
    ).rejects.toThrow();
    expect(useTeamStore.getState().teams[0].requireTwoFactor).toBeUndefined();
  });

  it("loads teams from local SQLite without calling the server API", async () => {
    vi.mocked(invoke).mockResolvedValue([
      {
        id: "team-1",
        name: "Ops",
        ownerId: "account-1",
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ]);
    await useTeamStore.getState().fetchTeams();
    expect(invoke).toHaveBeenCalledWith("local_teams", {
      accountId: "account-1",
    });
    expect(teamsApi.listTeams).not.toHaveBeenCalled();
    expect(useTeamStore.getState().teams[0]).toMatchObject({
      id: "team-1",
      name: "Ops",
      ownerId: "account-1",
    });
  });

  it("selects the new team even when a newer team read overtakes the create's", async () => {
    const row = {
      name: "Alpha",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced",
      syncError: null,
    };
    let createdId = "";
    let reads = 0;
    const release: Array<(rows: unknown) => void> = [];
    const rows = () => [
      { ...row, id: "alpha" },
      { ...row, id: createdId, name: "Zeta" },
    ];
    vi.mocked(invoke).mockImplementation(((cmd: string, args: never) => {
      if (cmd === "queue_team_operation") {
        createdId = JSON.parse((args as { payload: string }).payload).team_id;
        return Promise.resolve(true);
      }
      if (cmd !== "local_teams") return Promise.resolve(true);
      reads++;
      if (reads > 2) return Promise.resolve(rows());
      return new Promise((r) => release.push(r));
    }) as never);
    const alpha = { ...row, id: "alpha", syncStatus: "synced" as const };
    useTeamStore.setState({ teams: [alpha], selectedTeam: alpha });
    const create = useTeamStore.getState().createTeam({ name: "Zeta" });
    await vi.waitFor(() => expect(reads).toBe(1));
    const newer = useTeamStore.getState().fetchTeams();
    await vi.waitFor(() => expect(reads).toBe(2));
    release[0](rows());
    await create.catch(() => {});
    release[1](rows());
    await Promise.all([create, newer]);
    expect(useTeamStore.getState().selectedTeam?.id).toBe(createdId);
  });

  it("overlapping creates settle after one read each and select the latest", async () => {
    const row = {
      name: "Team",
      ownerId: "o",
      createdAt: "c",
      updatedAt: "u",
      syncStatus: "synced",
      syncError: null,
    };
    const ids: string[] = [];
    const release: Array<(rows: unknown) => void> = [];
    vi.mocked(invoke).mockImplementation(((cmd: string, args: never) => {
      if (cmd === "queue_team_operation") {
        ids.push(JSON.parse((args as { payload: string }).payload).team_id);
        return Promise.resolve(true);
      }
      if (cmd !== "local_teams") return Promise.resolve(true);
      // Only the first two reads ever finish.
      return new Promise((r) => {
        if (release.length < 2) release.push(r);
      });
    }) as never);
    const settled: string[] = [];
    const first = useTeamStore
      .getState()
      .createTeam({ name: "A" })
      .then(() => settled.push("A"));
    await vi.waitFor(() => expect(release).toHaveLength(1));
    const second = useTeamStore
      .getState()
      .createTeam({ name: "B" })
      .then(() => settled.push("B"));
    await vi.waitFor(() => expect(release).toHaveLength(2));
    const rows = ids.map((id) => ({ ...row, id }));
    release[0](rows);
    release[1](rows);
    await vi.waitFor(() => expect(settled.sort()).toEqual(["A", "B"]), {
      timeout: 500,
    });
    await Promise.all([first, second]);
    expect(useTeamStore.getState().selectedTeam?.id).toBe(ids[1]);
  });

  it("keeps create errors visible and does not add a fake team", async () => {
    vi.mocked(invoke).mockRejectedValue(
      new Error("local database unavailable"),
    );
    await expect(
      useTeamStore.getState().createTeam({ name: "Ops" }),
    ).rejects.toThrow("local database unavailable");
    expect(invoke).toHaveBeenCalledWith(
      "queue_team_operation",
      expect.objectContaining({
        accountId: "account-1",
        operationType: "team.create",
      }),
    );
    expect(teamsApi.createTeam).not.toHaveBeenCalled();
    expect(useTeamStore.getState().teams).toEqual([]);
    expect(useTeamStore.getState().error).toBe("local database unavailable");
  });
});
