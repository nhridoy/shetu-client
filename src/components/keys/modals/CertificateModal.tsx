import { useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/Button";
import Modal from "@/components/ui/Modal";
import { useKeyStore } from "@/stores/keys/keyStore";

/** Paste or pick a key's `-cert.pub`; Rust checks it belongs to the key before saving. */
export default function CertificateModal({
  keyId,
  replacing,
  onClose,
  onSaved,
}: {
  keyId: string;
  replacing: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const edit = (value: string) => {
    setText(value);
    setError(null);
  };

  const save = async () => {
    setError(null);
    setSaving(true);
    const failed = await useKeyStore
      .getState()
      .setCertificate(keyId, text.trim());
    setSaving(false);
    if (failed) return setError(failed);
    onSaved();
    onClose();
  };

  return createPortal(
    <Modal
      onClose={onClose}
      title={replacing ? "Replace certificate" : "Add certificate"}
      maxWidth="max-w-lg"
      zClass="z-[60]"
    >
      <div className="space-y-3">
        <p className="text-sm text-dark-300">
          Paste the key's certificate (the <code>-cert.pub</code> file a CA
          signed) or choose the file.
        </p>
        <textarea
          name="certificate"
          aria-label="Certificate"
          value={text}
          onChange={(e) => edit(e.target.value)}
          rows={4}
          placeholder="ssh-ed25519-cert-v01@openssh.com AAAA…"
          className="w-full px-4 py-3 font-mono text-xs text-white rounded-lg bg-dark-800 focus:outline-none focus:ring-2 focus:ring-primary-500"
        />
        <input
          type="file"
          accept=".pub"
          aria-label="Certificate file"
          className="text-xs text-dark-300"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) edit(await file.text());
          }}
        />
        {error && <p className="text-sm text-red-500">{error}</p>}
        <div className="flex justify-end gap-3">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving || !text.trim()}
            onClick={() => void save()}
          >
            Save
          </Button>
        </div>
      </div>
    </Modal>,
    document.body,
  );
}
