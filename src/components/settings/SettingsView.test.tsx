// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) =>
    cmd === "list_known_hosts" ? [] : undefined,
  ),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    get: async () => undefined,
    set: async () => {},
    save: async () => {},
  }),
}));
const auth = vi.hoisted(() => ({
  user: { id: "u1", email: "a@x", full_name: "Ada" },
  updateProfile: vi.fn(),
  changePassword: vi.fn(),
  alwaysAsk: false,
  setAlwaysAsk: vi.fn(),
  serverAuthenticated: true,
}));
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: <T,>(select: (s: typeof auth) => T) => select(auth),
}));
vi.mock("@/stores/terminal/terminalStore", () => ({
  useTerminalStore: <T,>(select: (s: object) => T) =>
    select({ tabs: [], closeAllTabs: vi.fn() }),
}));
vi.mock("@/stores/update/updateStore", () => ({
  useUpdateStore: <T,>(select: (s: object) => T) =>
    select({
      status: "idle",
      error: null,
      checkForUpdates: vi.fn(),
      openReleasePage: vi.fn(),
    }),
}));
vi.mock("@/lib/logging/logging", () => ({
  exportLogs: vi.fn(),
  reportProblem: vi.fn(),
}));
vi.mock("./security/TwoFactorSettings", () => ({ default: () => null }));
vi.mock("./security/DevicesSettings", () => ({ default: () => null }));
vi.mock("./security/RecentActivity", () => ({ default: () => null }));

import Modal from "@/components/ui/Modal";
import SettingsView from "./SettingsView";
import { SECTIONS, SETTINGS_INDEX } from "./sections";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
const onClose = vi.fn();
async function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<SettingsView onClose={onClose} />));
}
beforeEach(() => {
  auth.serverAuthenticated = true;
  onClose.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const nav = () => document.querySelector('nav[aria-label="Settings"]');
const heading = () => document.querySelector("h2:not(.sr-only)")?.textContent;
const navButton = (label: string) =>
  [...(nav()?.querySelectorAll("button") ?? [])].find((b) =>
    b.textContent?.includes(label),
  ) as HTMLButtonElement;
function search(value: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  ) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("SettingsView", () => {
  it("opens on Account and switches category from the list", async () => {
    await mount();
    expect(heading()).toBe("Account");
    await act(async () => navButton("Terminal").click());
    expect(heading()).toBe("Terminal");
    expect(navButton("Terminal").getAttribute("aria-current")).toBe("page");
  });

  it("finds a setting and jumps to it", async () => {
    await mount();
    await act(async () => search("scroll"));
    const hit = navButton("Scrollback");
    expect(hit.textContent).toContain("Terminal");
    await act(async () => hit.click());
    expect(heading()).toBe("Terminal");
    expect(
      document.querySelector('[data-setting="scrollback"]'),
    ).not.toBeNull();
    expect(document.activeElement?.id).toBe("scrollback");
    expect(navButton("Appearance")).toBeDefined();
  });

  it("clears the search on Escape before closing settings", async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root?.render(
        <Modal bare ariaLabel="Settings" onClose={onClose}>
          <SettingsView onClose={onClose} />
        </Modal>,
      ),
    );
    await act(async () => search("scroll"));
    const input = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    ) as HTMLInputElement;
    const esc = () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    await act(async () => esc());
    expect(input.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => esc());
    expect(onClose).toHaveBeenCalled();
  });

  it("lands on a shortcut's key button, not Clear", async () => {
    await mount();
    await act(async () => search("Lock Shetu"));
    await act(async () => navButton("Lock Shetu").click());
    expect(document.activeElement?.hasAttribute("data-cap")).toBe(true);
  });

  it("lands on a visible control, skipping hidden file inputs", async () => {
    await mount();
    await act(async () => search("import settings"));
    await act(async () => navButton("Import settings").click());
    expect(document.activeElement?.textContent).toBe("Import…");
  });

  it("says when nothing matches", async () => {
    await mount();
    await act(async () => search("zzzz"));
    expect(nav()?.textContent).toContain("No settings match");
  });

  it("hides server-only settings from search when not signed in to a server", async () => {
    auth.serverAuthenticated = false;
    await mount();
    await act(async () => search("devices"));
    expect(nav()?.textContent).toContain("No settings match");
  });

  it("renders every indexed setting on its page", async () => {
    await mount();
    for (const section of SECTIONS) {
      await act(async () => navButton(section.label).click());
      for (const entry of SETTINGS_INDEX.filter(
        (e) => e.section === section.id,
      ))
        expect(
          document.querySelector(`[data-setting="${entry.id}"]`),
          `${section.id}/${entry.id}`,
        ).not.toBeNull();
    }
  });

  it("closes from its close button", async () => {
    await mount();
    await act(async () =>
      (
        document.querySelector(
          'button[aria-label="Close settings"]',
        ) as HTMLButtonElement
      ).click(),
    );
    expect(onClose).toHaveBeenCalled();
  });
});
