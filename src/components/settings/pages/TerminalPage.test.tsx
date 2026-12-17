// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: async () => {} }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import TerminalPage from "./TerminalPage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = useSettingsStore.getState().settings;
let root: Root | undefined;
beforeEach(async () => {
  useSettingsStore.setState({ settings: { ...defaults } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<TerminalPage />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const settings = () => useSettingsStore.getState().settings;

it("switches cursor blink and session recording", async () => {
  await act(async () =>
    (document.getElementById("cursor-blink") as HTMLElement).click(),
  );
  expect(settings().cursorBlink).toBe(false);
  expect(settings().recordTerminalOutput).toBe(false);
  await act(async () =>
    (document.getElementById("record-terminal-output") as HTMLElement).click(),
  );
  expect(settings().recordTerminalOutput).toBe(true);
});

it("picks a cursor style", async () => {
  await act(async () =>
    (
      document.querySelector('[data-cursor-style="bar"]') as HTMLElement
    ).click(),
  );
  expect(settings().cursorStyle).toBe("bar");
});

it("shows scrollback with thousands separators", () => {
  expect(document.body.textContent).toContain("10,000 lines");
});
