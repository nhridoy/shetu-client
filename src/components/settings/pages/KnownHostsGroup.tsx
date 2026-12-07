import {
  ArrowClockwiseIcon,
  FingerprintIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsGroup } from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import ConfirmDialog from "@/components/ui/ConfirmDialog";

interface KnownHost {
  host: string;
  port: number;
  fingerprint: string;
}

const label = (h: KnownHost) =>
  h.port === 22 ? h.host : `${h.host}:${h.port}`;

/** Settings → SSH: host keys saved on this device (Rust known_hosts). */
export default function KnownHostsGroup() {
  const [hosts, setHosts] = useState<KnownHost[] | null>(null);
  const [error, setError] = useState(false);
  // Kept apart from `error`, which the reload after a failed forget clears.
  const [forgetFailed, setForgetFailed] = useState(false);
  // null: no dialog; "all": clear everything; otherwise the host to forget.
  const [confirm, setConfirm] = useState<KnownHost | "all" | null>(null);

  // Only the newest list request may update the view; an older one can land late.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    setError(false);
    try {
      const list = await invoke<KnownHost[]>("list_known_hosts");
      if (request === latest.current) setHosts(list);
    } catch {
      if (request === latest.current) setError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const forget = async () => {
    const target = confirm;
    setConfirm(null);
    setForgetFailed(false);
    try {
      if (target === "all") await invoke("clear_known_hosts");
      else if (target)
        await invoke("remove_known_host", {
          host: target.host,
          port: target.port,
        });
    } catch {
      setForgetFailed(true);
    }
    await load();
  };

  return (
    <SettingsGroup
      title="Known hosts"
      description="Host keys you've verified. Forget one and Shetu asks you to verify it again on the next connection."
      actions={
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void load()}
          >
            <ArrowClockwiseIcon size={13} aria-hidden="true" />
            Refresh
          </Button>
          {!!hosts?.length && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-danger-400 hover:text-danger-300"
              onClick={() => setConfirm("all")}
            >
              Clear all
            </Button>
          )}
        </>
      }
    >
      <div data-setting="known-hosts">
        {forgetFailed && (
          <p
            role="alert"
            className="px-4 py-2.5 text-sm text-danger-400 border-b border-dark-800"
          >
            Couldn't forget that host key. Try again.
          </p>
        )}
        {error ? (
          <p role="alert" className="px-4 py-3.5 text-sm text-danger-400">
            Couldn't load known hosts.
          </p>
        ) : hosts === null ? (
          <p className="px-4 py-3.5 text-sm text-dark-400">Loading…</p>
        ) : hosts.length === 0 ? (
          <p className="px-4 py-3.5 text-sm text-dark-400">
            No saved host keys yet. They're saved when you verify a server on
            your first connection.
          </p>
        ) : (
          <ul className="divide-y divide-dark-800">
            {hosts.map((h) => (
              <li
                key={`${h.host}:${h.port}`}
                className="group flex items-center gap-3 px-4 py-2.5"
              >
                <FingerprintIcon
                  size={16}
                  className="shrink-0 text-dark-500"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-sm text-white">
                    {label(h)}
                  </p>
                  <p className="truncate font-mono text-xs text-dark-500">
                    {h.fingerprint}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Forget ${label(h)}`}
                  className="text-dark-500 hover:text-danger-400"
                  onClick={() => setConfirm(h)}
                >
                  <TrashIcon size={13} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "all" ? "Forget all host keys?" : "Forget host key?"}
        message={
          confirm === "all"
            ? "Every server will ask you to verify its fingerprint again on the next connection."
            : `${confirm ? label(confirm) : ""} will ask you to verify its fingerprint again on the next connection.`
        }
        confirmLabel={confirm === "all" ? "Forget all" : "Forget"}
        destructive
        onConfirm={() => void forget()}
        onCancel={() => setConfirm(null)}
      />
    </SettingsGroup>
  );
}
