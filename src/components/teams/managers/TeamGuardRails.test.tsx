// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ setGuardRails: vi.fn() }));
vi.mock("@/stores/teams/teamStore", () => ({
  useTeamStore: (pick: (s: unknown) => unknown) =>
    pick({ setGuardRails: mocks.setGuardRails }),
}));

import { TeamApiError } from "@/lib/api/teams";
import type { GuardRails, Team } from "@/stores/teams/teamStore";
import TeamGuardRails from "./TeamGuardRails";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const team = (rails: Partial<GuardRails> = {}): Team => ({
  id: "t1",
  name: "Ops",
  ownerId: "u1",
  createdAt: "",
  updatedAt: "",
  syncStatus: "synced",
  guardRails: {
    keysOnly: false,
    requireJumpHost: false,
    blockExport: false,
    restrictForwards: false,
    forwardAllowList: [],
    ...rails,
  },
});

let root: Root;
let container: HTMLDivElement;
async function render(t: Team, canManage = true) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(<TeamGuardRails team={t} canManage={canManage} />),
  );
}
const toggle = (id: string) =>
  container.querySelector(`#${id}`) as HTMLButtonElement;
const box = () => container.querySelector("textarea") as HTMLTextAreaElement;
const save = () =>
  [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Save destinations"),
  ) as HTMLButtonElement;
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set?.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  mocks.setGuardRails.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("team guard rails", () => {
  it("turns each rule on through the store", async () => {
    await render(team());
    for (const [id, key] of [
      ["team-keys-only", "keysOnly"],
      ["team-require-jump-host", "requireJumpHost"],
      ["team-block-export", "blockExport"],
      ["team-restrict-forwards", "restrictForwards"],
    ]) {
      await act(async () => toggle(id).click());
      expect(mocks.setGuardRails).toHaveBeenLastCalledWith("t1", {
        [key]: true,
      });
    }
  });

  it("shows the destination list only while forwards are limited, and saves it", async () => {
    await render(team());
    expect(box()).toBeNull();
    act(() => root.unmount());
    await render(
      team({ restrictForwards: true, forwardAllowList: ["db:5432"] }),
    );
    expect(box().value).toBe("db:5432");
    expect(save().disabled).toBe(true);
    await type("db:5432\n 10.0.0.7:* \n");
    await act(async () => save().click());
    expect(mocks.setGuardRails).toHaveBeenCalledWith("t1", {
      forwardAllowList: ["db:5432", "10.0.0.7:*"],
    });
  });

  it("shows the server's reason for a bad destination", async () => {
    mocks.setGuardRails.mockRejectedValue(
      new TeamApiError(400, "VALIDATION_ERROR", '"db" is not host:port'),
    );
    await render(team({ restrictForwards: true }));
    await type("db");
    await act(async () => save().click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      '"db" is not host:port.',
    );
  });

  it("explains a failed switch", async () => {
    mocks.setGuardRails.mockRejectedValue(new Error("offline"));
    await render(team());
    await act(async () => toggle("team-keys-only").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't change the rule. Check your connection and try again.",
    );
  });

  it("tells members which rules apply, and nothing when none do", async () => {
    await render(team(), false);
    expect(container.textContent).toBe("");
    act(() => root.unmount());
    await render(
      team({
        keysOnly: true,
        requireJumpHost: true,
        blockExport: true,
        restrictForwards: true,
        forwardAllowList: ["db:5432"],
      }),
      false,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Sign in with a key");
    expect(text).toContain("Connect through a jump host");
    expect(text).toContain("Hosts can't be exported");
    expect(text).toContain("Port forwards can only reach db:5432");
    expect(container.querySelector("button")).toBeNull();
  });

  it("says forwards are off when the limit has an empty list", async () => {
    await render(team({ restrictForwards: true }), false);
    expect(container.textContent).toContain("Port forwards are turned off");
  });
});
