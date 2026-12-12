// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ setAllowedIps: vi.fn() }));
vi.mock("@/stores/teams/teamStore", () => ({
  useTeamStore: (pick: (s: unknown) => unknown) =>
    pick({ setAllowedIps: mocks.setAllowedIps }),
}));

import { TeamApiError } from "@/lib/api/teams";
import type { Team } from "@/stores/teams/teamStore";
import TeamAllowedIps from "./TeamAllowedIps";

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
async function render(t: Team) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<TeamAllowedIps team={t} />));
}
const box = () => container.querySelector("textarea") as HTMLTextAreaElement;
const save = () =>
  [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Save"),
  ) as HTMLButtonElement;
async function type(text: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  mocks.setAllowedIps.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("team allowed IP addresses", () => {
  it("shows the saved list and saves an edited one", async () => {
    await render(team({ allowedIps: ["10.0.0.0/8"] }));
    expect(box().value).toBe("10.0.0.0/8");
    expect(save().disabled).toBe(true);
    await type("10.0.0.0/8\n 203.0.113.5 \n\n");
    expect(save().disabled).toBe(false);
    await act(async () => save().click());
    expect(mocks.setAllowedIps).toHaveBeenCalledWith("t1", [
      "10.0.0.0/8",
      "203.0.113.5",
    ]);
  });

  it("keeps edits typed while a save is pending", async () => {
    let finish: () => void = () => {};
    mocks.setAllowedIps.mockImplementation(
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    await render(team());
    await type("10.0.0.0/8");
    await act(async () => save().click());
    await type("10.0.0.0/8\n192.0.2.7");
    await act(async () => finish());
    expect(box().value).toBe("10.0.0.0/8\n192.0.2.7");
  });

  it("clears the list with an empty box", async () => {
    await render(team({ allowedIps: ["10.0.0.0/8"] }));
    await type("");
    await act(async () => save().click());
    expect(mocks.setAllowedIps).toHaveBeenCalledWith("t1", []);
  });

  it("explains when the caller's own address is missing", async () => {
    mocks.setAllowedIps.mockRejectedValue(
      new TeamApiError(
        409,
        "IP_NOT_IN_LIST",
        "add the address you are using now (203.0.113.5) to the list",
      ),
    );
    await render(team());
    await type("10.0.0.0/8");
    await act(async () => save().click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Add the address you are using now (203.0.113.5) to the list.",
    );
  });

  it("shows a generic message when the save fails otherwise", async () => {
    mocks.setAllowedIps.mockRejectedValue(new Error("offline"));
    await render(team());
    await type("10.0.0.0/8");
    await act(async () => save().click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't save the addresses. Check your connection and try again.",
    );
  });
});
