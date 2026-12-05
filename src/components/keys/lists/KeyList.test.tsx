// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

// A stand-in import dialog that imports one key with a certificate.
vi.mock("@/components/keys/modals/ImportKeyModal", () => ({
  default: ({ onImport }: { onImport: (k: object) => Promise<void> }) => (
    <button
      type="button"
      onClick={() =>
        onImport({ name: "new", certificate: "ssh-ed25519-cert-v01 AAAA" })
      }
    >
      do-import
    </button>
  ),
}));

import { useKeyStore } from "@/stores/keys/keyStore";
import { useVaultStore } from "@/stores/vault/vaultStore";
import KeyList from "./KeyList";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
const key = (id: string, name: string) => ({
  id,
  name,
  keyType: "ed25519",
  publicKey: `ssh-ed25519 AAAA ${name}`,
  encryptedPrivateKey: "",
  fingerprint: `SHA256:${id}`,
  createdAt: "1",
});
const view = (validBefore: number, extra: Record<string, unknown> = {}) => ({
  keyId: "me",
  principals: ["deploy"],
  validAfter: 0,
  validBefore,
  forever: false,
  caFingerprint: "SHA256:ca",
  expired: false,
  notYetValid: false,
  ...extra,
});
const getCertificate = vi.fn(async (id: string) =>
  id === "k1"
    ? view(Number.MAX_SAFE_INTEGER, { forever: true })
    : id === "k2"
      ? view(Date.UTC(2027, 2, 12) / 1000)
      : id === "k3"
        ? view(Date.UTC(2026, 11, 3) / 1000, { expired: true })
        : null,
);
const setCertificate = vi.fn(async () => null as string | null);

beforeEach(() => {
  vi.clearAllMocks();
  useVaultStore.setState({ currentVaultId: "v1" });
  useKeyStore.setState({
    keys: [
      key("k1", "forever"),
      key("k2", "dated"),
      key("k3", "old"),
      key("k4", "plain"),
    ],
    fetchKeys: vi.fn(async () => true),
    getCertificate,
    setCertificate,
  } as never);
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  document.body.innerHTML = "";
});

async function render() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root?.render(
      <MemoryRouter>
        <KeyList />
      </MemoryRouter>,
    ),
  );
  await act(async () => {});
}
const text = () => document.body.textContent ?? "";
const card = (name: string) =>
  [...document.querySelectorAll('[role="button"]')].find((c) =>
    c.textContent?.includes(name),
  ) as HTMLElement;
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );

describe("KeyList certificates", () => {
  it("shows each key's certificate state", async () => {
    await render();
    expect(card("forever").textContent).toContain("Certificate · no expiry");
    expect(card("dated").textContent).toContain(
      "Certificate · until 12 Mar 2027",
    );
    expect(card("old").textContent).toContain("Certificate expired 3 Dec 2026");
    expect(card("plain").textContent).not.toContain("Certificate");
  });

  it("details list the certificate and Remove clears it", async () => {
    await render();
    await act(async () => card("dated").click());
    expect(text()).toContain("Principals");
    expect(text()).toContain("deploy");
    expect(text()).toContain("SHA256:ca");
    expect(button("Replace certificate…")).toBeDefined();
    await act(async () => button("Remove certificate")?.click());
    expect(setCertificate).toHaveBeenCalledWith("k2", null);
  });

  it("a key imported with a certificate shows it", async () => {
    // Only a saved certificate is there to load.
    const saved = new Set<string>();
    let newId = "";
    useKeyStore.setState({
      keys: [key("k4", "plain")],
      importKey: vi.fn(async (k: { id: string }) => {
        newId = k.id;
        useKeyStore.setState({ keys: [key("k4", "plain"), key(k.id, "new")] });
      }),
      setCertificate: vi.fn(async (id: string) => {
        saved.add(id);
        return null;
      }),
      getCertificate: vi.fn(async (id: string) =>
        saved.has(id) ? view(Number.MAX_SAFE_INTEGER, { forever: true }) : null,
      ),
    } as never);
    await render();
    await act(async () => button("Import")?.click());
    await act(async () => button("do-import")?.click());
    await act(async () => {});
    expect(useKeyStore.getState().setCertificate).toHaveBeenCalledWith(
      newId,
      "ssh-ed25519-cert-v01 AAAA",
    );
    expect(card("new").textContent).toContain("Certificate · no expiry");
  });

  it("a key without a certificate offers to add one", async () => {
    await render();
    await act(async () => card("plain").click());
    expect(button("Add certificate…")).toBeDefined();
    expect(button("Remove certificate")).toBeUndefined();
  });
});
