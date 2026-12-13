// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  clear: vi.fn(async () => {}),
  toast: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: async () => {} }),
}));
vi.mock("@/lib/terminal/commandHistory", () => ({
  clearCommandHistory: m.clear,
}));
vi.mock("sonner", () => ({
  toast: Object.assign(m.toast, { success: m.toast, error: m.toast }),
}));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import ShellIntegration from "./ShellIntegration";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = useSettingsStore.getState().settings;
let root: Root | undefined;
beforeEach(async () => {
  useSettingsStore.setState({ settings: { ...defaults } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<ShellIntegration />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const button = (text: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === text || b.getAttribute("aria-label") === text,
  ) as HTMLButtonElement;
const click = (el: HTMLElement) => act(async () => el.click());

it("turns suggestions off and on", async () => {
  expect(useSettingsStore.getState().settings.autosuggestEnabled).toBe(true);
  await click(document.getElementById("autosuggest-enabled") as HTMLElement);
  expect(useSettingsStore.getState().settings.autosuggestEnabled).toBe(false);
});

it("offers installed programs only once switched on", async () => {
  expect(useSettingsStore.getState().settings.suggestInstalledCommands).toBe(
    false,
  );
  await click(
    document.getElementById("suggest-installed-commands") as HTMLElement,
  );
  expect(useSettingsStore.getState().settings.suggestInstalledCommands).toBe(
    true,
  );
});

it("clears the command history after asking", async () => {
  await click(button("Clear command history"));
  expect(m.clear).not.toHaveBeenCalled();
  await click(button("Clear history"));
  expect(m.clear).toHaveBeenCalled();
});

it("explains the list and asks for no shell setup", () => {
  const text = document.body.textContent ?? "";
  expect(text).toContain("Suggest commands as you type");
  expect(text).toContain(
    "Works in any shell. Nothing typed at a hidden prompt, like a password, is saved.",
  );
  expect(text).not.toContain("133;");
  expect(button("Copy bash setup")).toBeUndefined();
});
