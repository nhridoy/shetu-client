// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    entries: async () => [],
    set: async () => {},
    save: async () => {},
  }),
}));
vi.mock("@/lib/db/db");
vi.mock("@/lib/crypto/crypto");
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: { getState: () => ({ user: { id: "u1" } }) },
}));

import { useHostStore } from "@/stores/hosts/hostStore";
import { useIdentityStore } from "@/stores/identities/identityStore";
import { useKeyStore } from "@/stores/keys/keyStore";
import { useProxyStore } from "@/stores/proxies/proxyStore";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { useUnsavedChanges } from "@/stores/ui/unsavedChangesStore";
import { useVaultStore } from "@/stores/vault/vaultStore";
import GroupForm from "./GroupForm";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => useSettingsStore.getState().initSettings());

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
});

const click = (el: Element | undefined) => {
  if (!el) throw new Error("element not found");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};
const byText = (sel: string, text: string) =>
  [...document.querySelectorAll(sel)].find((e) =>
    e.textContent?.includes(text),
  );
const changeInput = (el: Element | null, value: string) =>
  act(() => {
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    set?.call(el, value);
    el?.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = async () => {
  await act(async () => {
    document
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
};

async function mount(
  group?: { id: string; name: string },
  decrypted = {},
  load?: () => Promise<unknown>,
) {
  const createGroup = vi.fn();
  const updateGroup = vi.fn();
  const getDecryptedGroup = vi.fn(
    load ?? (async () => ({ ...group, ...decrypted })),
  );
  useHostStore.setState({
    createGroup,
    updateGroup,
    getDecryptedGroup,
    hosts: [
      { id: "b", name: "bastion", vaultId: "v1" },
      { id: "j", name: "jump2", vaultId: "v1" },
    ],
    groups: [],
  } as never);
  useVaultStore.setState({ currentVaultId: "v1" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <GroupForm
        group={group && { ...group, sortOrder: 0, createdAt: "" }}
        onClose={() => {}}
      />,
    );
  });
  return { createGroup, updateGroup };
}

const card = (title: string) =>
  [...document.querySelectorAll("aside section")].find(
    (c) => c.querySelector("h3")?.textContent === title,
  );
const fillName = (v: string) =>
  changeInput(document.querySelector('input[id$="name"]'), v);
const focusIn = (el: Element | null) =>
  act(() => {
    if (!el) throw new Error("no element to focus");
    (el as HTMLElement).focus();
    el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
const choose = (label: string) =>
  act(() => {
    const option = [...document.querySelectorAll("[role=option]")].find(
      (e) => e.textContent === label,
    );
    if (!option) throw new Error(`option "${label}" not found`);
    option.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
  });
const keyButton = () =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Key",
  );
beforeEach(() => {
  useKeyStore.setState({
    keys: [
      {
        id: "k1",
        name: "deploy-key",
        keyType: "ed25519",
        publicKey: "",
        encryptedPrivateKey: "",
        createdAt: "1",
      },
    ],
    fetchKeys: vi.fn(async () => true),
  });
});

describe("GroupForm", () => {
  it("shows cards in order without toggles", async () => {
    await mount();
    expect(document.querySelector("aside h2")?.textContent).toBe("New group");
    expect(document.body.textContent).toContain(
      "Hosts in this group use these unless they set their own.",
    );
    expect(
      [...document.querySelectorAll("aside section h3")].map(
        (h) => h.textContent,
      ),
    ).toEqual([
      "General",
      "Credentials",
      "Connection",
      "On connect",
      "Environment",
    ]);
    expect(byText("button", "Credentials")).toBeUndefined();
    expect(byText("button", "Advanced")).toBeUndefined();
    expect(document.body.textContent).toContain("On connect");
  });

  it("group credentials are plain fields", async () => {
    await mount();
    expect(document.getElementById("authType")).toBeNull();
    expect(document.querySelector('input[name="username"]')).toBeTruthy();
    expect(document.querySelector('input[name="password"]')).toBeTruthy();
    expect(keyButton()).toBeDefined();
  });

  it("has a Port field in Connection", async () => {
    await mount();
    expect(
      card("Connection")?.querySelector('input[name="port"]'),
    ).toBeTruthy();
  });

  it("puts Add variable in the Environment card header", async () => {
    await mount();
    const add = byText("button", "Add variable") as HTMLElement;
    expect(card("Environment")?.querySelector("header")?.contains(add)).toBe(
      true,
    );
    click(add);
    expect(document.querySelector('input[placeholder="NAME"]')).toBeTruthy();
  });

  it("group Port and keepalive read Not set; help names the parent group", async () => {
    await mount();
    expect(
      (document.querySelector('input[name="port"]') as HTMLInputElement)
        .placeholder,
    ).toBe("Not set");
    expect(
      (document.querySelector('input[name="username"]') as HTMLInputElement)
        .placeholder,
    ).toBe("Not set");
    expect(document.body.textContent).toContain(
      "Seconds. Empty uses the parent group or default; 0 turns it off.",
    );
  });

  it("maps port and keepalive: set values are sent, clearing sends null", async () => {
    const { updateGroup } = await mount(
      { id: "g1", name: "Prod" },
      { port: 2222, keepaliveSecs: 30 },
    );
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({
      port: 2222,
      keepaliveSecs: 30,
    });
    changeInput(document.querySelector('input[name="port"]'), "");
    changeInput(document.querySelector('input[name="keepaliveSecs"]'), "");
    await submit();
    expect(updateGroup.mock.calls[1][1]).toMatchObject({
      port: null,
      keepaliveSecs: null,
    });
  });

  it("loaded values are the baseline, so only typing makes it dirty", async () => {
    await mount({ id: "g1", name: "prod" }, { username: "deploy" });
    expect(useUnsavedChanges.getState().dirty).toBe(false);
    fillName("prod2");
    await act(async () => {});
    expect(useUnsavedChanges.getState().dirty).toBe(true);
  });

  it("titles the edit panel with the group name", async () => {
    await mount({ id: "g1", name: "prod" });
    expect(document.querySelector("aside h2")?.textContent).toBe(
      "Edit group · prod",
    );
  });

  it("creates a group with username and password credentials", async () => {
    const { createGroup } = await mount();
    fillName("Prod");
    changeInput(document.querySelector('input[id$="username"]'), "deploy");
    changeInput(document.querySelector('input[type="password"]'), "pw");
    await submit();
    expect(createGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Prod",
        username: "deploy",
        authType: "password",
        password: "pw",
      }),
    );
    const arg = createGroup.mock.calls[0][0];
    expect(arg.keyId).toBeUndefined();
    expect(arg.startup).toBeUndefined();
  });

  it("creates a group that logs in with an identity", async () => {
    useIdentityStore.setState({
      identities: [
        {
          id: "i1",
          name: "deploy@prod",
          vaultId: "v1",
          sortOrder: 0,
          createdAt: "1",
        },
      ],
      error: null,
      fetchIdentities: vi.fn(async () => {}),
      getDecryptedIdentity: vi.fn(async () => null),
    });
    const { createGroup } = await mount();
    fillName("Prod");
    focusIn(document.querySelector('input[name="username"]'));
    choose("deploy@prod");
    await submit();
    expect(createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ authType: "identity", identityId: "i1" }),
    );
    expect(createGroup.mock.calls[0][0].password).toBeUndefined();
  });

  it("labels the null startup choice Not set", async () => {
    await mount();
    click(document.getElementById("startupMode") ?? undefined);
    const labels = [...document.querySelectorAll("[role=option]")].map(
      (e) => e.textContent,
    );
    expect(labels).toContain("Not set");
    expect(labels).not.toContain("None");
  });

  it("a key alone saves key", async () => {
    const { createGroup } = await mount();
    fillName("Prod");
    click(keyButton());
    choose("deploy-key");
    await submit();
    expect(createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ authType: "key", keyId: "k1" }),
    );
  });

  it("shows the same env name error as hosts", async () => {
    await mount();
    fillName("Prod");
    click(byText("button", "Add variable"));
    changeInput(document.querySelector('input[placeholder="NAME"]'), "1X");
    await submit();
    expect(document.body.textContent).toContain("no leading digit");
  });

  it("loads decrypted values when editing and keeps them on save", async () => {
    const { updateGroup } = await mount(
      { id: "g1", name: "Prod" },
      {
        username: "deploy",
        authType: "password",
        password: "pw",
        keepaliveSecs: 30,
        env: [{ name: "LANG", value: "C" }],
        startup: { command: "ls" },
        forwardAgent: true,
      },
    );
    await submit();
    expect(updateGroup).toHaveBeenCalledWith(
      "g1",
      expect.objectContaining({
        name: "Prod",
        username: "deploy",
        authType: "password",
        password: "pw",
        keyId: null,
        keepaliveSecs: 30,
        env: [{ name: "LANG", value: "C" }],
        startup: { command: "ls" },
        forwardAgent: true,
      }),
    );
  });

  it("clearing a group's login sends null authType", async () => {
    const { updateGroup } = await mount(
      { id: "g1", name: "Prod" },
      { username: "deploy", authType: "password", password: "pw" },
    );
    changeInput(document.querySelector('input[name="password"]'), "");
    await submit();
    expect(updateGroup).toHaveBeenCalledWith(
      "g1",
      expect.objectContaining({ authType: null, password: null, keyId: null }),
    );
  });

  it("a None group says so and can be cleared", async () => {
    const { updateGroup } = await mount(
      { id: "g1", name: "Prod" },
      { authType: "none" },
    );
    expect(document.body.textContent).toContain("No login");
    click(byText("button", "Clear"));
    await submit();
    expect(updateGroup.mock.calls[0][1].authType).toBeNull();
  });

  it("an untouched None group keeps none", async () => {
    const { updateGroup } = await mount(
      { id: "g1", name: "Prod" },
      { authType: "none" },
    );
    await submit();
    expect(updateGroup.mock.calls[0][1].authType).toBe("none");
  });

  describe("while the stored values are unavailable", () => {
    const group = { id: "g1", name: "Prod" };
    const nameOnly = (updateGroup: ReturnType<typeof vi.fn>) => {
      expect(updateGroup).toHaveBeenCalledTimes(1);
      const patch = updateGroup.mock.calls[0][1];
      expect(Object.keys(patch).sort()).toEqual(["name", "parentId"]);
      expect(patch.name).toBe("Prod");
    };

    it("does not save before the stored values load, then keeps typed name", async () => {
      let resolve: (v: unknown) => void = () => {};
      const { updateGroup } = await mount(
        group,
        {},
        () => new Promise((r) => (resolve = r)),
      );
      changeInput(document.querySelector('input[id$="name"]'), "Renamed");
      await submit();
      expect(updateGroup).not.toHaveBeenCalled();
      await act(async () => {
        resolve({ ...group, username: "deploy" });
      });
      expect(
        (document.querySelector('input[id$="name"]') as HTMLInputElement).value,
      ).toBe("Renamed");
      await submit();
      expect(updateGroup).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ name: "Renamed", username: "deploy" }),
      );
    });

    it("saves only the name when the group can't be read", async () => {
      const { updateGroup } = await mount(group, {}, async () => null);
      expect(document.body.textContent).toContain("Couldn't load");
      expect(card("General")?.textContent).not.toContain("Couldn't load");
      await submit();
      nameOnly(updateGroup);
    });

    it("locks the credential and option fields when the group can't be read", async () => {
      await mount(group, {}, async () => null);
      expect(
        (document.querySelector('input[id$="name"]') as HTMLInputElement)
          .disabled,
      ).toBe(false);
      for (const title of [
        "Credentials",
        "Connection",
        "On connect",
        "Environment",
      ]) {
        const controls = card(title)?.querySelectorAll("input, button") ?? [];
        expect(controls.length).toBeGreaterThan(0);
        // happy-dom's :disabled ignores a disabled fieldset ancestor.
        for (const el of controls)
          expect(
            el.matches(":disabled") || !!el.closest("fieldset[disabled]"),
          ).toBe(true);
      }
    });

    it("shows an error and saves only the name when loading fails", async () => {
      const { updateGroup } = await mount(group, {}, async () => {
        throw new Error("boom");
      });
      expect(document.body.textContent).toContain("Couldn't load");
      await submit();
      nameOnly(updateGroup);
    });
  });
});

describe("GroupForm jump hosts", () => {
  const group = { id: "g1", name: "prod" };
  const pickMode = (label: string) => {
    click(document.getElementById("jumpMode") ?? undefined);
    choose(label);
  };

  it("Inherit saves null", async () => {
    const { updateGroup } = await mount(group, { jumpChain: ["b"] });
    pickMode("Inherit from parent");
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({ jumpChain: null });
  });

  it("Custom saves the list", async () => {
    const { updateGroup } = await mount(group);
    pickMode("Custom");
    click(document.querySelector("[data-jump-add] button") ?? undefined);
    choose("jump2");
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({ jumpChain: ["j"] });
  });

  it("No jump host saves an empty list", async () => {
    const { updateGroup } = await mount(group);
    pickMode("No jump host");
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({ jumpChain: [] });
  });

  it("a saved chain opens as Custom", async () => {
    await mount(group, { jumpChain: ["b", "j"] });
    expect(document.querySelector("[data-route-preview]")?.textContent).toBe(
      "You → bastion → jump2 → hosts in this group",
    );
  });
});

describe("GroupForm proxy", () => {
  const group = { id: "g1", name: "prod" };
  const pickProxy = (label: string) => {
    click(document.getElementById("proxyMode") ?? undefined);
    choose(label);
  };
  beforeEach(() => {
    useProxyStore.setState({
      proxies: [
        { id: "p1", name: "corp", vaultId: "v1", sortOrder: 0, createdAt: "1" },
      ],
      fetchProxies: vi.fn(async () => {}),
    });
  });

  it("Inherit saves null", async () => {
    const { updateGroup } = await mount(group, { proxy: { id: "p1" } });
    pickProxy("Inherit from parent");
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({ proxy: null });
  });

  it("No proxy saves none", async () => {
    const { updateGroup } = await mount(group);
    pickProxy("No proxy");
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({
      proxy: { none: true },
    });
  });

  it("a saved proxy saves its id", async () => {
    const { updateGroup } = await mount(group);
    pickProxy("corp");
    await submit();
    expect(updateGroup.mock.calls[0][1]).toMatchObject({
      proxy: { id: "p1" },
    });
  });
});
