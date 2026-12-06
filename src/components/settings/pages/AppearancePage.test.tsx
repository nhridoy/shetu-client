// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: async () => {} }),
}));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import { useThemeStore } from "@/stores/themeStore";
import AppearancePage from "./AppearancePage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = useSettingsStore.getState().settings;
let root: Root | undefined;
beforeEach(async () => {
  useSettingsStore.setState({ settings: { ...defaults } });
  useThemeStore.setState({ currentTheme: "dark" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<AppearancePage />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

it("picks a theme from its preview card", async () => {
  const nord = document.querySelector<HTMLButtonElement>(
    '[data-theme-id="nord"]',
  );
  expect(nord?.getAttribute("aria-pressed")).toBe("false");
  expect(nord?.getAttribute("aria-label")).toBe("Nord");
  await act(async () => nord?.click());
  expect(useThemeStore.getState().currentTheme).toBe("nord");
  expect(nord?.getAttribute("aria-pressed")).toBe("true");
});

it("changes the font family", async () => {
  await act(async () =>
    (document.getElementById("font-family") as HTMLElement).click(),
  );
  const option = [
    ...document.querySelectorAll<HTMLElement>("[role=option]"),
  ].find((o) => o.textContent?.trim() === "Fira Code") as HTMLElement;
  await act(async () =>
    option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })),
  );
  expect(useSettingsStore.getState().settings.fontFamily).toBe("Fira Code");
});

it("previews text in the chosen font", () => {
  const preview = document.querySelector<HTMLElement>("[data-font-preview]");
  expect(preview?.style.fontFamily).toContain("JetBrains Mono");
  expect(preview?.style.fontSize).toBe("14px");
});
