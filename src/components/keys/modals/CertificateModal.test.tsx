// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { useKeyStore } from "@/stores/keys/keyStore";
import CertificateModal from "./CertificateModal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
const setCertificate = vi.fn(async () => null as string | null);

beforeEach(() => {
  setCertificate.mockClear();
  useKeyStore.setState({ setCertificate } as never);
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  document.body.innerHTML = "";
});

async function open(onClose = vi.fn(), replacing = false) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root?.render(
      <CertificateModal
        keyId="k1"
        replacing={replacing}
        onClose={onClose}
        onSaved={() => {}}
      />,
    ),
  );
  return onClose;
}

function setValue(el: Element | null, value: string) {
  if (!el) throw new Error("missing field");
  Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );

describe("CertificateModal", () => {
  it("saves pasted text and closes", async () => {
    const onClose = await open();
    expect(document.body.textContent).toContain("Add certificate");
    await act(async () =>
      setValue(
        document.querySelector('textarea[name="certificate"]'),
        "ssh-ed25519-cert-v01@openssh.com AAAA me",
      ),
    );
    await act(async () => button("Save")?.click());
    expect(setCertificate).toHaveBeenCalledWith(
      "k1",
      "ssh-ed25519-cert-v01@openssh.com AAAA me",
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("shows the save error inline and stays open", async () => {
    setCertificate.mockResolvedValueOnce(
      "This certificate is for a different key",
    );
    const onClose = await open(vi.fn(), true);
    expect(document.body.textContent).toContain("Replace certificate");
    await act(async () =>
      setValue(document.querySelector('textarea[name="certificate"]'), "x"),
    );
    await act(async () => button("Save")?.click());
    expect(document.body.textContent).toContain(
      "This certificate is for a different key",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("editing the certificate clears the last error", async () => {
    setCertificate.mockResolvedValueOnce("Not an OpenSSH certificate");
    await open();
    const area = document.querySelector('textarea[name="certificate"]');
    await act(async () => setValue(area, "x"));
    await act(async () => button("Save")?.click());
    expect(document.body.textContent).toContain("Not an OpenSSH certificate");
    await act(async () => setValue(area, "y"));
    expect(document.body.textContent).not.toContain(
      "Not an OpenSSH certificate",
    );
  });
});
