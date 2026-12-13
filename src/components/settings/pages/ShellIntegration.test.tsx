// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  writeText: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
  toast: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: m.writeText,
}));
vi.mock("@/lib/terminal/commandHistory", () => ({
  clearCommandHistory: m.clear,
}));
vi.mock("sonner", () => ({
  toast: Object.assign(m.toast, { success: m.toast, error: m.toast }),
}));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import ShellIntegration, { SETUP } from "./ShellIntegration";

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

it("clears the command history after asking", async () => {
  await click(button("Clear command history"));
  expect(m.clear).not.toHaveBeenCalled();
  await click(button("Clear history"));
  expect(m.clear).toHaveBeenCalled();
});

it("copies each shell's setup lines", async () => {
  await click(button("Copy bash setup"));
  expect(m.writeText).toHaveBeenCalledWith(SETUP.bash);
  await click(button("Copy zsh setup"));
  expect(m.writeText).toHaveBeenCalledWith(SETUP.zsh);
  expect(document.body.textContent).toContain(SETUP.bash);
});

it("says suggestions also come from snippets", () => {
  expect(document.body.textContent).toContain(
    "or of a one-line snippet without variables",
  );
});

it("names the fish version that marks prompts itself", () => {
  expect(document.body.textContent).toContain("fish 4.3 and later");
});

it("marks the prompt with every OSC 133 step", () => {
  for (const script of Object.values(SETUP))
    for (const mark of ["133;A", "133;B", "133;C", "133;D"])
      expect(script).toContain(mark);
});
