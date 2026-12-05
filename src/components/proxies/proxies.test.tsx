// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import KeysPage from "@/pages/KeysPage";
import { useProxyStore } from "@/stores/proxies/proxyStore";
import { useVaultStore } from "@/stores/vault/vaultStore";
import ProxyList from "./ProxyList";
import ProxyModal from "./ProxyModal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const text = () => document.body.textContent ?? "";
let root: Root | undefined;

function setValue(el: Element | null, value: string) {
  if (!el) throw new Error("missing input");
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
const field = (name: string) =>
  document.querySelector(`input[name="${name}"], textarea[name="${name}"]`);
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label || b.title === label,
  );
const pick = async (id: string, label: string) => {
  await act(async () => document.getElementById(id)?.click());
  await act(async () => {
    const option = [...document.querySelectorAll("[role=option]")].find(
      (e) => e.textContent === label,
    );
    if (!option) throw new Error(`option "${label}" not found`);
    option.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
  });
};

async function render(node: React.ReactNode) {
  const created = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  root = created;
  await act(async () => created.render(<MemoryRouter>{node}</MemoryRouter>));
}

const proxy = {
  id: "p1",
  name: "corp",
  vaultId: "v1",
  sortOrder: 0,
  createdAt: "1",
};
const saveProxy = vi.fn(async () => "p-new");
const deleteProxy = vi.fn(async () => {});
const proxyUsage = vi.fn(async () => ({ hosts: 0, groups: 0 }));
const getDecryptedProxy = vi.fn(async () => ({
  kind: "socks5" as const,
  host: "proxy.corp",
  port: 1080,
  username: "",
  hasPassword: false,
  command: "",
}));

beforeEach(() => {
  h.invoke.mockReset();
  h.invoke.mockResolvedValue([]);
  useVaultStore.setState({ currentVaultId: "v1" });
  useProxyStore.setState({
    proxies: [],
    fetchProxies: vi.fn(async () => {}),
    saveProxy,
    deleteProxy,
    proxyUsage,
    getDecryptedProxy,
  });
  vi.clearAllMocks();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

describe("ProxyModal", () => {
  it("requires a name and an address", async () => {
    await render(<ProxyModal onClose={() => {}} onSaved={() => {}} />);
    await act(async () => button("Save")?.click());
    expect(text()).toContain("Name is required");
    expect(text()).toContain("Enter the proxy address");
    expect(saveProxy).not.toHaveBeenCalled();
  });

  it("saves a SOCKS5 proxy; an empty port uses the default", async () => {
    const onSaved = vi.fn();
    await render(<ProxyModal onClose={() => {}} onSaved={onSaved} />);
    expect(field("port")?.getAttribute("placeholder")).toBe("1080");
    await act(async () => {
      setValue(field("name"), "corp");
      setValue(field("host"), "proxy.corp");
      setValue(field("username"), "u");
      setValue(field("password"), "pw");
    });
    await act(async () => button("Save")?.click());
    expect(saveProxy).toHaveBeenCalledWith({
      vaultId: "v1",
      name: "corp",
      patch: {
        kind: "socks5",
        host: "proxy.corp",
        port: null,
        username: "u",
        password: "pw",
        command: null,
      },
    });
    expect(onSaved).toHaveBeenCalledWith("p-new");
  });

  it("a command proxy shows the command field and the device notice", async () => {
    await render(<ProxyModal onClose={() => {}} onSaved={() => {}} />);
    await pick("kind", "Command");
    expect(field("host")).toBeNull();
    expect(text()).toContain("Each device asks before running this command.");
    expect(text()).toContain("%h host · %p port · %r user");
    await act(async () => {
      setValue(field("name"), "cloudflared");
      setValue(field("command"), "cloudflared access ssh --hostname %h");
    });
    await act(async () => button("Save")?.click());
    expect(saveProxy).toHaveBeenCalledWith({
      vaultId: "v1",
      name: "cloudflared",
      patch: {
        kind: "command",
        command: "cloudflared access ssh --hostname %h",
        host: null,
        port: null,
        username: null,
        password: null,
      },
    });
  });

  it("editing keeps the saved password when left empty", async () => {
    getDecryptedProxy.mockResolvedValueOnce({
      kind: "http",
      host: "squid",
      port: 3128,
      username: "u",
      hasPassword: true,
      command: "",
    } as never);
    await render(
      <ProxyModal proxy={proxy} onClose={() => {}} onSaved={() => {}} />,
    );
    expect((field("host") as HTMLInputElement).value).toBe("squid");
    await act(async () => button("Save")?.click());
    expect(saveProxy).toHaveBeenCalledWith({
      id: "p1",
      vaultId: "v1",
      name: "corp",
      patch: {
        kind: "http",
        host: "squid",
        port: 3128,
        username: "u",
        password: "",
        command: null,
      },
    });
  });
});

describe("ProxyList", () => {
  it("lists proxies with their kind and address", async () => {
    useProxyStore.setState({ proxies: [proxy] });
    await render(<ProxyList />);
    expect(text()).toContain("corp");
    expect(text()).toContain("SOCKS5 · proxy.corp:1080");
  });

  it("shows only the current vault's proxies", async () => {
    useProxyStore.setState({
      proxies: [
        proxy,
        { ...proxy, id: "p2", name: "elsewhere", vaultId: "v2" },
      ],
    });
    await render(<ProxyList />);
    expect(text()).toContain("corp");
    expect(text()).not.toContain("elsewhere");
  });

  it("delete warns about hosts and groups that use it", async () => {
    useProxyStore.setState({ proxies: [proxy] });
    proxyUsage.mockResolvedValueOnce({ hosts: 2, groups: 1 });
    await render(<ProxyList />);
    await act(async () => button("Delete proxy")?.click());
    expect(text()).toContain(
      "Used by 2 hosts and 1 group. They won't connect until you pick another proxy.",
    );
  });

  it("is a tab on the Keys page", async () => {
    await render(<KeysPage />);
    await act(async () => button("Proxies")?.click());
    expect(text()).toContain("No proxies");
  });
});
