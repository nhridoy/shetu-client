// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, save: async () => {} }),
}));

import { useSettingsStore } from "@/stores/settings/settingsStore";
import SshPage from "./SshPage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = useSettingsStore.getState().settings;
let knownHosts: { host: string; port: number; fingerprint: string }[] = [];

beforeEach(() => {
  useSettingsStore.setState({ settings: { ...defaults } });
  knownHosts = [
    { host: "db.internal", port: 22, fingerprint: "SHA256:aaa" },
    { host: "web", port: 2222, fingerprint: "SHA256:bbb" },
  ];
  mocks.invoke.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === "list_known_hosts") return knownHosts.map((h) => ({ ...h }));
    if (cmd === "remove_known_host")
      knownHosts = knownHosts.filter(
        (h) => !(h.host === args.host && h.port === args.port),
      );
    if (cmd === "clear_known_hosts") knownHosts = [];
    return undefined;
  });
});

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
});

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<SshPage />));
  return container;
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  ) as HTMLButtonElement;

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("renders the connection defaults", async () => {
  await mount();
  for (const label of [
    "Keepalive interval",
    "Connect timeout",
    "Terminal type",
    "SSH agent socket",
    "Leave empty to use the system agent (SSH_AUTH_SOCK, Windows OpenSSH agent or Pageant).",
  ])
    expect(text()).toContain(label);
});

it("rejects an out-of-range keepalive and accepts 0", async () => {
  const c = await mount();
  const input = c.querySelector<HTMLInputElement>("#ssh-keepalive");
  if (!input) throw new Error("missing keepalive input");
  await act(async () => type(input, "3"));
  expect(text()).toContain("Use 0 (off) or 5–600 seconds");
  expect(useSettingsStore.getState().settings.sshKeepaliveSecs).toBe(30);
  await act(async () => type(input, "0"));
  expect(useSettingsStore.getState().settings.sshKeepaliveSecs).toBe(0);
});

it("trims the agent socket path", async () => {
  const c = await mount();
  const input = c.querySelector<HTMLInputElement>("#ssh-agent-path");
  if (!input) throw new Error("missing agent input");
  await act(async () => type(input, " /run/agent.sock "));
  expect(useSettingsStore.getState().settings.sshAgentPath).toBe(
    "/run/agent.sock",
  );
});

it("switches trusting new hosts on", async () => {
  const c = await mount();
  expect(text()).toContain(
    "Skip the fingerprint check the first time you connect to a server. Changed keys still ask.",
  );
  const sw = c.querySelector<HTMLElement>("#trust-new-hosts");
  expect(sw?.getAttribute("role")).toBe("switch");
  await act(async () => sw?.click());
  expect(useSettingsStore.getState().settings.trustNewHosts).toBe(true);
  expect(mocks.invoke).toHaveBeenCalledWith("set_trust_new_hosts", {
    enabled: true,
  });
});

it("lists known hosts and forgets one after confirming", async () => {
  await mount();
  expect(text()).toContain("db.internal");
  expect(text()).toContain("SHA256:aaa");
  expect(text()).toContain("web:2222");
  await act(async () => button("Forget db.internal").click());
  expect(mocks.invoke).not.toHaveBeenCalledWith(
    "remove_known_host",
    expect.anything(),
  );
  await act(async () => button("Forget").click());
  expect(mocks.invoke).toHaveBeenCalledWith("remove_known_host", {
    host: "db.internal",
    port: 22,
  });
  expect(text()).not.toContain("db.internal");
  expect(text()).toContain("web:2222");
});

it("clears all known hosts after confirming", async () => {
  await mount();
  await act(async () => button("Clear all").click());
  await act(async () => button("Forget all").click());
  expect(mocks.invoke).toHaveBeenCalledWith("clear_known_hosts");
  expect(text()).toContain("No saved host keys yet");
});

it("says so when the list can't load", async () => {
  mocks.invoke.mockImplementation(async (cmd) => {
    if (cmd === "list_known_hosts") throw new Error("not in Tauri");
  });
  await mount();
  expect(text()).toContain("Couldn't load known hosts.");
});

it("keeps the error visible when forgetting a host fails", async () => {
  mocks.invoke.mockImplementation(async (cmd) => {
    if (cmd === "list_known_hosts") return knownHosts.map((h) => ({ ...h }));
    if (cmd === "remove_known_host") throw new Error("disk full");
  });
  await mount();
  await act(async () => button("Forget db.internal").click());
  await act(async () => button("Forget").click());
  expect(text()).toContain("Couldn't forget that host key.");
});

it("ignores a list response that arrives after a newer one", async () => {
  let resolveFirst: (v: unknown) => void = () => {};
  let calls = 0;
  mocks.invoke.mockImplementation((cmd: string) => {
    if (cmd !== "list_known_hosts") return Promise.resolve();
    calls++;
    if (calls === 1)
      return new Promise((r) => {
        resolveFirst = r;
      });
    return Promise.resolve([]);
  });
  await mount();
  await act(async () => button("Refresh").click());
  expect(text()).toContain("No saved host keys yet");
  await act(async () =>
    resolveFirst([{ host: "stale.example", port: 22, fingerprint: "x" }]),
  );
  expect(text()).not.toContain("stale.example");
});
