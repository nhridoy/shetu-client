// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: async () => {} }),
}));

import { DEFAULT_HIGHLIGHT_RULES } from "@/lib/terminal/highlight";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import KeywordHighlighting from "./KeywordHighlighting";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = useSettingsStore.getState().settings;
let root: Root | undefined;
beforeEach(async () => {
  useSettingsStore.setState({ settings: { ...defaults } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<KeywordHighlighting />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const rules = () => useSettingsStore.getState().settings.highlightRules;
// Each row's controls are named "<label> <n>" or "<label>, keyword <n>".
const all = (label: string) =>
  [
    ...document.querySelectorAll(
      `[aria-label^="${label} "], [aria-label^="${label},"]`,
    ),
  ] as HTMLElement[];
const button = (text: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === text,
  ) as HTMLButtonElement;
const click = (el: HTMLElement) => act(async () => el.click());

async function type(element: HTMLElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("switches highlighting on and off", async () => {
  await click(document.getElementById("highlight-enabled") as HTMLElement);
  expect(useSettingsStore.getState().settings.highlightEnabled).toBe(true);
});

it("edits a keyword and shows why an expression is invalid", async () => {
  expect(all("Keyword")).toHaveLength(DEFAULT_HIGHLIGHT_RULES.length);
  await type(all("Keyword")[0], "(oops");
  expect(rules()[0].pattern).toBe("(oops");
  expect(document.body.textContent).toContain("Not a valid expression");
  await click(all("Regex")[0]);
  expect(rules()[0].regex).toBe(false);
  expect(document.body.textContent).not.toContain("Not a valid expression");
});

it("toggles match case and notify, and picks a color", async () => {
  await click(all("Match case")[1]);
  await click(all("Notify")[1]);
  await type(all("Color")[1], "#123abc");
  expect(rules()[1]).toMatchObject({
    caseSensitive: true,
    notify: true,
    color: "#123abc",
  });
});

it("adds, removes and restores keywords", async () => {
  await click(button("Add keyword"));
  expect(rules()).toHaveLength(3);
  expect(rules()[2]).toMatchObject({
    pattern: "",
    regex: false,
    notify: false,
  });
  await type(all("Keyword")[2], "panic");
  expect(rules()[2].pattern).toBe("panic");
  await click(all("Remove keyword")[0]);
  await click(all("Remove keyword")[0]);
  expect(rules().map((r) => r.pattern)).toEqual(["panic"]);
  await click(button("Restore defaults"));
  expect(rules()).toEqual(DEFAULT_HIGHLIGHT_RULES);
});

it("names each row's controls so they can be told apart", async () => {
  expect(document.querySelector('[aria-label="Keyword 2"]')).not.toBeNull();
  expect(
    document.querySelector('[aria-label="Regex, keyword 1"]'),
  ).not.toBeNull();
  const input = document.querySelector(
    '[aria-label="Keyword 1"]',
  ) as HTMLElement;
  await type(input, "(oops");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const note = document.getElementById(
    input.getAttribute("aria-describedby") ?? "",
  );
  expect(note?.textContent).toContain("Not a valid expression");
});
