// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.2.3" }));
const backup = vi.hoisted(() => ({
  buildBackup: vi.fn(() => ({ app: "shetu", version: 1 })),
  applyBackup: vi.fn(),
}));
vi.mock("@/lib/settings/backup", () => backup);
const fs = vi.hoisted(() => ({ writeTextFile: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-fs", () => fs);
vi.mock("@/lib/sftp/localFs", () => ({
  saveFilePicker: vi.fn(async () => "/home/me/shetu-settings.json"),
}));
vi.mock("@/lib/common/utils", async (orig) => ({
  ...(await orig<typeof import("@/lib/common/utils")>()),
  isTauriAvailable: () => true,
}));
vi.mock("@/lib/logging/logging", () => ({
  exportLogs: vi.fn(),
  reportProblem: vi.fn(),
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

import AboutPage from "./AboutPage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
beforeEach(async () => {
  backup.applyBackup.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<AboutPage />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const text = () => document.body.textContent ?? "";
async function pick(contents: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[type="file"]',
  ) as HTMLInputElement;
  const file = new File([contents], "s.json", { type: "application/json" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
  });
}

it("shows the app version", () => {
  expect(text()).toContain("1.2.3");
});

it("reports what an import applied and skipped", async () => {
  backup.applyBackup.mockResolvedValue({ applied: 5, skipped: 2 });
  await pick('{"app":"shetu","version":1}');
  expect(backup.applyBackup).toHaveBeenCalledWith({ app: "shetu", version: 1 });
  expect(text()).toContain(
    "Imported 5 settings. Skipped 2 that weren't valid.",
  );
});

it("explains a file that isn't a settings file", async () => {
  await pick("not json");
  expect(text()).toContain("Not a Shetu settings file");
  backup.applyBackup.mockRejectedValue(new Error("boom"));
  await pick("{}");
  expect(text()).toContain("boom");
});

const button = (t: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === t,
  ) as HTMLButtonElement;

it("saves an export where the user picks and says where", async () => {
  await act(async () => button("Export…").click());
  expect(fs.writeTextFile).toHaveBeenCalledWith(
    "/home/me/shetu-settings.json",
    expect.stringContaining('"app": "shetu"'),
  );
  expect(text()).toContain("Saved to /home/me/shetu-settings.json");
});

it("blocks a second import until the first finishes", async () => {
  let finish: (v: unknown) => void = () => {};
  backup.applyBackup.mockReturnValue(
    new Promise((r) => {
      finish = r;
    }),
  );
  await pick('{"app":"shetu","version":1}');
  expect(button("Import…").disabled).toBe(true);
  await act(async () => finish({ applied: 1, skipped: 0 }));
  expect(button("Import…").disabled).toBe(false);
});
