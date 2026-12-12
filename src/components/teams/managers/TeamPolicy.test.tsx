// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ setRequireTwoFactor: vi.fn() }));
vi.mock("@/stores/teams/teamStore", () => ({
  useTeamStore: (pick: (s: unknown) => unknown) =>
    pick({ setRequireTwoFactor: mocks.setRequireTwoFactor }),
}));

import { TeamApiError } from "@/lib/api/teams";
import type { Team } from "@/stores/teams/teamStore";
import TeamPolicy from "./TeamPolicy";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const team = (extra: Partial<Team> = {}): Team => ({
  id: "t1",
  name: "Ops",
  ownerId: "u1",
  createdAt: "",
  updatedAt: "",
  syncStatus: "synced",
  ...extra,
});

let root: Root;
let container: HTMLDivElement;
async function render(t: Team, canManage: boolean) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(<TeamPolicy team={t} canManage={canManage} />),
  );
}
const toggle = () =>
  container.querySelector<HTMLButtonElement>('[role="switch"]');

beforeEach(() => {
  mocks.setRequireTwoFactor.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("team policy", () => {
  it("lets an owner or admin turn on required two-factor", async () => {
    await render(team(), true);
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle()?.click());
    expect(mocks.setRequireTwoFactor).toHaveBeenCalledWith("t1", true);
  });

  it("shows the switch on and turns it off", async () => {
    await render(team({ requireTwoFactor: true }), true);
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle()?.click());
    expect(mocks.setRequireTwoFactor).toHaveBeenCalledWith("t1", false);
  });

  it("keeps a team's switch busy while its own request is pending, after visiting another team", async () => {
    const pending: (() => void)[] = [];
    mocks.setRequireTwoFactor.mockImplementation(
      () => new Promise<void>((r) => pending.push(r)),
    );
    await render(team(), true);
    await act(async () => toggle()?.click());
    await act(async () =>
      root.render(<TeamPolicy team={team({ id: "t2" })} canManage />),
    );
    await act(async () => toggle()?.click());
    await act(async () => root.render(<TeamPolicy team={team()} canManage />));
    expect(toggle()?.disabled).toBe(true);
    await act(async () => pending[1]());
    expect(toggle()?.disabled).toBe(true);
    await act(async () => pending[0]());
    expect(toggle()?.disabled).toBe(false);
  });

  it("explains that the owner needs two-factor first", async () => {
    mocks.setRequireTwoFactor.mockRejectedValue(
      new TeamApiError(409, "TWO_FACTOR_NEEDED", "x"),
    );
    await render(team(), true);
    await act(async () => toggle()?.click());
    expect(container.textContent).toContain(
      "Turn on two-factor for your own account first.",
    );
  });

  it("members see the rule but can't change it", async () => {
    await render(team({ requireTwoFactor: true }), false);
    expect(toggle()).toBeNull();
    expect(container.textContent).toContain(
      "This team requires two-factor sign-in.",
    );
  });

  it("tells a blocked member how to get the shared vaults back", async () => {
    await render(
      team({ requireTwoFactor: true, blocked: "two_factor_required" }),
      false,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      "Turn on two-factor in Settings → Security to see its shared vaults.",
    );
  });

  it("tells a member outside the allowed networks why vaults are missing", async () => {
    await render(team({ blocked: "ip_not_allowed" }), false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "This team only allows access from approved networks.",
    );
  });

  it("shows nothing to members when the team has no rule", async () => {
    await render(team(), false);
    expect(container.textContent).toBe("");
  });
});
