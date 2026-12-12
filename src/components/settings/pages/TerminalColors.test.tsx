// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
// Saving to disk resolves at once unless a test holds it open.
const disk = vi.hoisted(() => ({ saved: Promise.resolve() }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: () => disk.saved }),
}));

import { COLOR_KEYS, type ColorScheme } from "@/lib/terminal/colorSchemes";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { useThemeStore } from "@/stores/themeStore";
import TerminalColors from "./TerminalColors";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = useSettingsStore.getState().settings;
const settings = () => useSettingsStore.getState().settings;
const mine: ColorScheme = {
  id: "c1",
  name: "Mine",
  ...(Object.fromEntries(COLOR_KEYS.map((key) => [key, "#123456"])) as Omit<
    ColorScheme,
    "id" | "name"
  >),
};

let root: Root | undefined;
async function render() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<TerminalColors />));
}
beforeEach(() => {
  useSettingsStore.setState({ settings: { ...defaults } });
  useThemeStore.setState({ currentTheme: "dark" });
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement;

async function type(element: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function chooseFile(name: string, text: string) {
  const input = document.getElementById(
    "terminal-scheme-file",
  ) as HTMLInputElement;
  Object.defineProperty(input, "files", {
    value: [new File([text], name)],
    configurable: true,
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {});
}

it("picks a built-in palette apart from the app theme", async () => {
  await render();
  await act(async () =>
    (document.getElementById("terminal-scheme") as HTMLElement).click(),
  );
  const option = [
    ...document.querySelectorAll<HTMLElement>("[role=option]"),
  ].find((o) => o.textContent?.trim() === "Dracula") as HTMLElement;
  await act(async () =>
    option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })),
  );
  expect(settings().terminalScheme).toBe("theme:dracula");
});

it("creates a custom scheme and uses it", async () => {
  await render();
  await act(async () => button("New scheme").click());
  await type(
    document.getElementById("scheme-name") as HTMLInputElement,
    "Ocean",
  );
  await type(
    document.querySelector('[aria-label="Red hex"]') as HTMLInputElement,
    "#ff0000",
  );
  await act(async () => button("Save scheme").click());
  const [scheme] = settings().customSchemes;
  expect(scheme).toMatchObject({ name: "Ocean", red: "#ff0000" });
  expect(settings().terminalScheme).toBe(`custom:${scheme.id}`);
  expect(document.getElementById("scheme-name")).toBeNull();
});

it("won't save a color that isn't #rrggbb", async () => {
  await render();
  await act(async () => button("New scheme").click());
  await type(
    document.getElementById("scheme-name") as HTMLInputElement,
    "Ocean",
  );
  await type(
    document.querySelector('[aria-label="Red hex"]') as HTMLInputElement,
    "red",
  );
  expect(button("Save scheme").disabled).toBe(true);
  expect(document.body.textContent).toContain("Red: use a #rrggbb color.");
  expect(settings().customSchemes).toEqual([]);
});

it("imports an iTerm2 file and selects it", async () => {
  await render();
  const color = (key: string) =>
    `<key>${key}</key><dict><key>Red Component</key><real>1</real><key>Green Component</key><real>0</real><key>Blue Component</key><real>0</real></dict>`;
  const keys = [
    ...Array.from({ length: 16 }, (_, i) => `Ansi ${i} Color`),
    "Background Color",
    "Foreground Color",
  ];
  await chooseFile(
    "Ocean.itermcolors",
    `<?xml version="1.0"?><plist version="1.0"><dict>${keys.map(color).join("")}</dict></plist>`,
  );
  const [scheme] = settings().customSchemes;
  expect(scheme).toMatchObject({ name: "Ocean", background: "#ff0000" });
  expect(settings().terminalScheme).toBe(`custom:${scheme.id}`);
  expect(document.body.textContent).toContain("Imported Ocean.");
});

it("says what is wrong with a file and saves nothing", async () => {
  await render();
  await chooseFile("broken.json", "{ not json");
  expect(document.body.textContent).toContain(
    "broken.json isn't valid JSON (comments aren't supported).",
  );
  expect(settings().customSchemes).toEqual([]);
});

it("refuses an import whose colors can't be read", async () => {
  await render();
  const keys = [
    ...Array.from({ length: 16 }, (_, i) => `Ansi ${i} Color`),
    "Background Color",
    "Foreground Color",
  ];
  const color = (key: string) =>
    `<key>${key}</key><dict><key>Red Component</key><real>abc</real><key>Green Component</key><real>0</real><key>Blue Component</key><real>0</real></dict>`;
  await chooseFile(
    "Odd.itermcolors",
    `<?xml version="1.0"?><plist version="1.0"><dict>${keys.map(color).join("")}</dict></plist>`,
  );
  expect(document.body.textContent).toContain(
    "Odd.itermcolors has a bad Background Color.",
  );
  expect(settings().customSchemes).toEqual([]);
});

it("refuses a file over 1 MB without reading it", async () => {
  await render();
  const input = document.getElementById(
    "terminal-scheme-file",
  ) as HTMLInputElement;
  const big = new File(["x".repeat(1024 * 1024 + 1)], "big.json");
  const text = vi.spyOn(big, "text");
  Object.defineProperty(input, "files", { value: [big], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("big.json is larger than 1 MB.");
  expect(text).not.toHaveBeenCalled();
  expect(settings().customSchemes).toEqual([]);
});

it("keeps a scheme saved while a file was being read", async () => {
  await render();
  let finish: (text: string) => void = () => {};
  const file = new File([""], "late.json");
  vi.spyOn(file, "text").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const input = document.getElementById(
    "terminal-scheme-file",
  ) as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    useSettingsStore.setState({
      settings: { ...settings(), customSchemes: [mine] },
    });
  });
  const wt = Object.fromEntries(
    COLOR_KEYS.filter((k) => k !== "cursor" && k !== "selection").map((k) => [
      k === "magenta" ? "purple" : k === "brightMagenta" ? "brightPurple" : k,
      "#abcdef",
    ]),
  );
  await act(async () => finish(JSON.stringify({ name: "Late", ...wt })));
  await act(async () => {});
  expect(settings().customSchemes.map((s) => s.name)).toEqual(["Mine", "Late"]);
});

it("closes the editor when its scheme is deleted", async () => {
  useSettingsStore.setState({
    settings: {
      ...defaults,
      customSchemes: [mine],
      terminalScheme: "custom:c1",
    },
  });
  await render();
  await act(async () => button("Edit").click());
  await act(async () => button("Delete").click());
  await act(async () => button("Delete scheme").click());
  expect(document.getElementById("scheme-name")).toBeNull();
  expect(settings().terminalScheme).toBe("");
});

it("edits and deletes the chosen custom scheme", async () => {
  useSettingsStore.setState({
    settings: {
      ...defaults,
      customSchemes: [mine],
      terminalScheme: "custom:c1",
    },
  });
  await render();
  await act(async () => button("Edit").click());
  await type(
    document.getElementById("scheme-name") as HTMLInputElement,
    "Renamed",
  );
  await act(async () => button("Save scheme").click());
  expect(settings().customSchemes).toEqual([{ ...mine, name: "Renamed" }]);

  await act(async () => button("Delete").click());
  await act(async () => button("Delete scheme").click());
  expect(settings().customSchemes).toEqual([]);
  expect(settings().terminalScheme).toBe("");
});

describe("while saving to disk is slow", () => {
  let finishSaving = () => {};
  beforeEach(() => {
    disk.saved = new Promise((resolve) => {
      finishSaving = resolve;
    });
  });
  afterEach(() => {
    finishSaving();
    disk.saved = Promise.resolve();
  });

  it("selects an imported scheme at once, so a later pick isn't overwritten", async () => {
    await render();
    const wt = Object.fromEntries(
      COLOR_KEYS.filter((k) => k !== "cursor" && k !== "selection").map((k) => [
        k === "magenta" ? "purple" : k === "brightMagenta" ? "brightPurple" : k,
        "#abcdef",
      ]),
    );
    await chooseFile("one.json", JSON.stringify({ name: "One", ...wt }));
    const [scheme] = settings().customSchemes;
    expect(settings().terminalScheme).toBe(`custom:${scheme.id}`);
  });

  it("keeps a newer draft open when an earlier save finishes", async () => {
    await render();
    await act(async () => button("New scheme").click());
    await type(document.getElementById("scheme-name") as HTMLInputElement, "A");
    await act(async () => button("Save scheme").click());
    await act(async () => button("New scheme").click());
    await type(document.getElementById("scheme-name") as HTMLInputElement, "B");
    await act(async () => finishSaving());
    await act(async () => {});
    expect(
      (document.getElementById("scheme-name") as HTMLInputElement | null)
        ?.value,
    ).toBe("B");
  });
});
