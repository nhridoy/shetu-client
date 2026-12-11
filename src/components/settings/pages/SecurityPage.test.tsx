// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(async () => ({ get: vi.fn(), set: vi.fn(), save: vi.fn() })),
}));
const auth = vi.hoisted(() => ({
  alwaysAsk: false,
  setAlwaysAsk: vi.fn(),
  serverAuthenticated: false,
}));
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: <T,>(select: (s: typeof auth) => T) => select(auth),
}));
const terminal = vi.hoisted(() => ({
  tabs: [{ id: "a" }, { id: "b" }],
  closeAllTabs: vi.fn(),
}));
vi.mock("@/stores/terminal/terminalStore", () => ({
  useTerminalStore: <T,>(select: (s: typeof terminal) => T) => select(terminal),
}));
vi.mock("../security/TwoFactorSettings", () => ({
  default: () => <p>two-factor stub</p>,
}));
vi.mock("../security/DevicesSettings", () => ({
  default: () => <p>devices stub</p>,
}));
vi.mock("../security/RecentActivity", () => ({
  default: () => <p>activity stub</p>,
}));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import SecurityPage from "./SecurityPage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
const update = vi.fn(async () => {});
function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root?.render(<SecurityPage />));
}
beforeEach(() => {
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      lockAfterIdleMinutes: 0,
      lockOnSystemLock: true,
    },
    updateSetting: update as never,
  }));
  update.mockClear();
  auth.setAlwaysAsk.mockClear();
  auth.serverAuthenticated = false;
  terminal.closeAllTabs.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const byText = (t: string) =>
  [
    ...document.querySelectorAll<HTMLElement>("button, [role=option], label"),
  ].find((el) => el.textContent?.trim() === t) as HTMLElement;
const text = () => document.body.textContent ?? "";

describe("SecurityPage", () => {
  it("idle select and sleep switch update settings", () => {
    mount();
    expect(text()).toContain("Lock after idle");
    act(() => (document.getElementById("lock-idle") as HTMLElement).click());
    // The house Select picks on mousedown.
    act(() => {
      byText("15 minutes").dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true }),
      );
    });
    expect(update).toHaveBeenCalledWith("lockAfterIdleMinutes", 15);
    const sleep = document.getElementById("lock-on-system") as HTMLElement;
    expect(sleep.getAttribute("role")).toBe("switch");
    act(() => sleep.click());
    expect(update).toHaveBeenCalledWith("lockOnSystemLock", false);
  });

  it("lets a signed-in user hide their activity from teammates", () => {
    auth.serverAuthenticated = true;
    useSettingsStore.setState((st) => ({
      settings: { ...st.settings, sharePresence: true },
    }));
    mount();
    expect(text()).toContain("Show my activity to teammates");
    const share = document.getElementById("share-presence") as HTMLElement;
    expect(share.getAttribute("aria-checked")).toBe("true");
    act(() => share.click());
    expect(update).toHaveBeenCalledWith("sharePresence", false);
  });

  it("hides the teammates switch without a server account", () => {
    mount();
    expect(document.getElementById("share-presence")).toBeNull();
  });

  it("switches asking for the password on every launch", () => {
    mount();
    act(() =>
      (document.getElementById("always-ask-password") as HTMLElement).click(),
    );
    expect(auth.setAlwaysAsk).toHaveBeenCalledWith(true);
  });

  it("closes all sessions only after confirming", () => {
    mount();
    act(() => byText("Close all (2)").click());
    expect(terminal.closeAllTabs).not.toHaveBeenCalled();
    act(() => byText("Close all").click());
    expect(terminal.closeAllTabs).toHaveBeenCalled();
  });

  it("shows server-backed sections only when signed in to a server", () => {
    mount();
    expect(text()).not.toContain("two-factor stub");
    act(() => root?.unmount());
    auth.serverAuthenticated = true;
    mount();
    for (const s of ["two-factor stub", "devices stub", "activity stub"])
      expect(text()).toContain(s);
  });
});
