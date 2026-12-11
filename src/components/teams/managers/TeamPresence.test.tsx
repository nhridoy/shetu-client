// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  presence: vi.fn(),
  listRows: vi.fn(async (_t: string, _v: string) => [
    { id: "web", name: "web-1" },
  ]),
  signal: (_kind: string) => {},
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/lib/live/live", () => ({
  onLiveSignal: (cb: (kind: string) => void) => {
    mocks.signal = cb;
  },
}));
vi.mock("@/lib/db/db", () => ({ listRows: mocks.listRows }));
vi.mock("@/lib/api/teams", async (orig) => {
  const real = await orig<typeof import("@/lib/api/teams")>();
  return { ...real, teamsApi: { presence: mocks.presence } };
});

import { TeamApiError } from "@/lib/api/teams";
import { PresenceLine, useTeamPresence } from "./TeamPresence";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ teamId }: { teamId: string }) {
  const presence = useTeamPresence(teamId);
  return (
    <ul>
      {["a", "b"].map((id) => (
        <li key={id} data-user={id}>
          <PresenceLine presence={presence?.[id]} />
        </li>
      ))}
    </ul>
  );
}

const roots: Root[] = [];
let container: HTMLDivElement;
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
const row = (id: string) =>
  container.querySelector(`[data-user="${id}"]`)?.textContent ?? "";

async function mount(teamId = "t1") {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<Harness teamId={teamId} />));
  await settle();
  return root;
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.presence.mockReset().mockResolvedValue([
    { user_id: "a", online: true, hosts: [] },
    { user_id: "b", online: false, hosts: [] },
  ]);
});
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("team presence", () => {
  it("shows Online for an online member and nothing for an offline one", async () => {
    await mount();
    expect(row("a")).toBe("Online");
    expect(row("b")).toBe("");
  });

  it("names the shared hosts a member is connected to", async () => {
    mocks.presence.mockResolvedValue([
      {
        user_id: "a",
        online: true,
        hosts: [
          { vault_id: "v1", item_id: "web" },
          { vault_id: "v1", item_id: "gone" },
        ],
      },
    ]);
    await mount();
    expect(row("a")).toBe("Connected to web-1, a shared host");
  });

  it("fetches again when a presence signal arrives", async () => {
    await mount();
    mocks.presence.mockResolvedValue([
      { user_id: "a", online: false, hosts: [] },
      { user_id: "b", online: true, hosts: [] },
    ]);
    act(() => {
      mocks.signal("presence");
      mocks.signal("presence");
      mocks.signal("changed");
    });
    await settle();
    expect(mocks.presence).toHaveBeenCalledTimes(2);
    expect(row("a")).toBe("");
    expect(row("b")).toBe("Online");
  });

  it("shows nothing on a server without presence", async () => {
    mocks.presence.mockRejectedValue(new TeamApiError(404, "NOT_FOUND", "x"));
    await mount();
    expect(row("a")).toBe("");
  });

  it("asks nothing without a team", async () => {
    await mount("");
    expect(mocks.presence).not.toHaveBeenCalled();
  });

  it("drops the last team's presence when the team changes", async () => {
    const root = await mount("t1");
    mocks.presence.mockReturnValue(new Promise(() => {}));
    await act(async () => root.render(<Harness teamId="t2" />));
    expect(row("a")).toBe("");
  });
});
