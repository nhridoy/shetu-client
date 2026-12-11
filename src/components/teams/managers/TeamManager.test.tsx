// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = {
  selectedTeam: null as Record<string, unknown> | null,
};
const noop = vi.fn().mockResolvedValue(undefined);
const setRequireTwoFactor = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
const presence = vi.hoisted(() => ({
  get: vi.fn(async (_teamId: string) => [] as unknown[]),
}));
vi.mock("@/lib/api/teams", async (orig) => {
  const real = await orig<typeof import("@/lib/api/teams")>();
  return { ...real, teamsApi: { ...real.teamsApi, presence: presence.get } };
});
vi.mock("@/components/teams/managers/SharedVaultManager", () => ({
  default: () => <div data-shared-vaults />,
}));
vi.mock("@/components/teams/managers/RevokedTeamEditsPanel", () => ({
  default: () => null,
}));
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({ user: { id: "me", public_key: "" } }),
}));
vi.mock("@/stores/teams/teamStore", () => ({
  useTeamStore: (pick?: (s: unknown) => unknown) => {
    const store = {
      teams: state.selectedTeam ? [state.selectedTeam] : [],
      selectedTeam: state.selectedTeam,
      fetchTeams: noop,
      fetchTeamDetails: noop,
      fetchMyInvites: noop,
      setRequireTwoFactor,
      pendingInvites: [],
      error: null,
      isLoading: false,
    };
    return pick ? pick(store) : store;
  },
}));

import TeamManager from "./TeamManager";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
});

const team = (extra: Record<string, unknown>) => ({
  id: "t1",
  name: "Ops",
  ownerId: "owner",
  members: [],
  syncStatus: "synced",
  ...extra,
});

function render(t: Record<string, unknown>) {
  state.selectedTeam = t;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<TeamManager />));
  return { container, root };
}

describe("required two-factor", () => {
  it("a change still pending on one team doesn't lock the switch on another", async () => {
    setRequireTwoFactor.mockReturnValue(new Promise(() => {}));
    const { container, root } = render(team({ ownerId: "me" }));
    const toggle = () =>
      container.querySelector<HTMLButtonElement>("#team-require-two-factor");
    await act(async () => toggle()?.click());
    expect(toggle()?.disabled).toBe(true);
    state.selectedTeam = team({ id: "t2", ownerId: "me" });
    act(() => root.render(<TeamManager />));
    expect(toggle()?.disabled).toBe(false);
  });

  it("doesn't offer a blocked team's cached vaults to open", () => {
    const { container, root } = render(
      team({ blocked: "two_factor_required" }),
    );
    expect(container.querySelector("[data-shared-vaults]")).toBeNull();
    state.selectedTeam = team({});
    act(() => root.render(<TeamManager />));
    expect(container.querySelector("[data-shared-vaults]")).not.toBeNull();
  });
});

describe("team deletion banner", () => {
  it("banner_shows_for_scheduled_owner", () => {
    const iso = "2026-12-13T12:00:00Z";
    const { container } = render(team({ ownerDeletionScheduledFor: iso }));
    const date = new Date(iso).toLocaleDateString(undefined, {
      dateStyle: "long",
    });
    expect(container.textContent).toContain(
      `This team's owner is deleting their account. The team and its shared vault will be deleted on ${date}.`,
    );
  });

  it("banner_clears_when_owner_cancels", () => {
    const { container, root } = render(
      team({ ownerDeletionScheduledFor: "2026-12-13T12:00:00Z" }),
    );
    state.selectedTeam = team({});
    act(() => root.render(<TeamManager />));
    expect(container.textContent).not.toContain("is deleting their account");
  });

  it("omits the banner for an invalid date or the owner themself", () => {
    expect(
      render(team({ ownerDeletionScheduledFor: "garbage" })).container
        .textContent,
    ).not.toContain("is deleting their account");
    expect(
      render(
        team({
          ownerId: "me",
          ownerDeletionScheduledFor: "2026-12-13T12:00:00Z",
        }),
      ).container.textContent,
    ).not.toContain("is deleting their account");
  });
});

describe("member presence", () => {
  it("marks an online member with a dot and a status line", async () => {
    presence.get.mockResolvedValue([
      { user_id: "alice", online: true, hosts: [] },
      { user_id: "bob", online: false, hosts: [] },
    ]);
    const member = (userId: string, username: string) => ({
      id: `m-${userId}`,
      userId,
      username,
      email: `${userId}@example.com`,
      role: "member",
    });
    const { container } = render(
      team({ members: [member("alice", "Alice"), member("bob", "Bob")] }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    const rowOf = (name: string) =>
      [...container.querySelectorAll("[data-member]")].find((el) =>
        el.textContent?.includes(name),
      ) as HTMLElement;
    expect(rowOf("Alice").textContent).toContain("Online");
    expect(rowOf("Alice").querySelector("[data-presence-dot]")).not.toBeNull();
    expect(rowOf("Bob").textContent).not.toContain("Online");
    expect(rowOf("Bob").querySelector("[data-presence-dot]")).toBeNull();
  });
});
