// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listed: [] as { id: string }[],
  switchVault: vi.fn(),
}));
vi.mock("@/stores/teams/sharedVaultStore", () => ({
  useSharedVaultStore: () => ({
    sharedVaults: [
      {
        id: "v9",
        name: "Ops",
        teamId: "t1",
        vaultId: "v9",
        createdAt: "",
        rotationState: "ready",
      },
    ],
    isLoading: false,
    error: null,
    fetchSharedVaults: vi.fn(),
    createSharedVault: vi.fn(),
    renameSharedVault: vi.fn(),
    deleteSharedVault: vi.fn(),
    rotateSharedVault: vi.fn(),
  }),
}));
vi.mock("@/stores/vault/vaultStore", () => {
  const state = () => ({
    vaults: mocks.listed,
    switchVault: mocks.switchVault,
  });
  return {
    useVaultStore: Object.assign(
      (pick: (s: ReturnType<typeof state>) => unknown) => pick(state()),
      { getState: state },
    ),
  };
});

import SharedVaultManager from "./SharedVaultManager";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
async function render() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(<SharedVaultManager teamId="t1" canManage={false} />),
  );
}
const openButton = () =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Open",
  );

beforeEach(() => {
  mocks.listed = [];
  mocks.switchVault.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("shared vault list", () => {
  it("can't open a shared vault that isn't in the vault list yet", async () => {
    await render();
    expect(openButton()?.disabled).toBe(true);
  });

  it("opens a shared vault once it is listed", async () => {
    mocks.listed = [{ id: "v9" }];
    await render();
    expect(openButton()?.disabled).toBe(false);
    await act(async () => openButton()?.click());
    expect(mocks.switchVault).toHaveBeenCalledWith("v9");
  });
});
