import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useForm, useWatch } from "react-hook-form";
import { Button } from "@/components/ui/Button";
import { FormInput } from "@/components/ui/forms/FormInput";
import { FormSelect } from "@/components/ui/forms/FormSelect";
import Modal from "@/components/ui/Modal";
import { extractError } from "@/lib/common/extractError";
import { isBlank } from "@/lib/schema/hosts/hostFormSchema";
import {
  DEFAULT_PROXY_PORT,
  PROXY_KIND_LABELS,
  type ProxyFormValues,
  proxyFormDefaultValues,
  proxyFormSchema,
} from "@/lib/schema/proxies/proxyFormSchema";
import {
  type ProxyPatch,
  type SavedProxy,
  useProxyStore,
} from "@/stores/proxies/proxyStore";
import { useVaultStore } from "@/stores/vault/vaultStore";

export default function ProxyModal({
  proxy,
  onClose,
  onSaved,
}: {
  proxy?: SavedProxy;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const currentVaultId = useVaultStore((s) => s.currentVaultId);
  const [storedPassword, setStoredPassword] = useState(false);
  const [removePassword, setRemovePassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Editing waits for the stored values, so a Save can't drop what wasn't loaded yet.
  const [hydrated, setHydrated] = useState(!proxy);
  const openedVaultId = useRef(currentVaultId);
  const { control, handleSubmit, reset, formState } = useForm<ProxyFormValues>({
    resolver: zodResolver(proxyFormSchema),
    defaultValues: proxyFormDefaultValues,
  });
  const kind = useWatch({ control, name: "kind" });

  useEffect(() => {
    if (!proxy) return;
    void useProxyStore
      .getState()
      .getDecryptedProxy(proxy.id)
      .then((view) => {
        if (!view) {
          setError("Couldn't load this proxy");
          return;
        }
        reset({
          ...proxyFormDefaultValues,
          name: proxy.name,
          kind: view.kind,
          host: view.host,
          port: view.kind === "command" ? "" : String(view.port),
          username: view.username,
          command: view.command,
        });
        setStoredPassword(view.hasPassword);
        setHydrated(true);
      })
      .catch(() => setError("Couldn't load this proxy"));
  }, [proxy, reset]);

  // A draft belongs to the vault it was opened in; a vault switch discards it.
  useEffect(() => {
    if (currentVaultId !== openedVaultId.current) onClose();
  }, [currentVaultId, onClose]);

  const onSubmit = async (data: ProxyFormValues) => {
    if (!hydrated) return;
    setError(null);
    const vaultId = proxy?.vaultId ?? currentVaultId;
    if (!vaultId) {
      setError("No vault selected");
      return;
    }
    // `null` clears what the other kinds stored; `""` keeps the saved password.
    const patch: ProxyPatch =
      data.kind === "command"
        ? {
            kind: "command",
            command: data.command.trim(),
            host: null,
            port: null,
            username: null,
            password: null,
          }
        : {
            kind: data.kind,
            host: data.host.trim(),
            port: isBlank(data.port) ? null : Number(data.port),
            username: data.username || null,
            password: data.password || (proxy && !removePassword ? "" : null),
            command: null,
          };
    try {
      const id = await useProxyStore.getState().saveProxy({
        ...(proxy && { id: proxy.id }),
        vaultId,
        name: data.name,
        patch,
      });
      if (!id) throw new Error(useProxyStore.getState().error ?? "");
      onSaved(id);
      onClose();
    } catch (e) {
      setError(extractError(e, "Failed to save proxy"));
    }
  };

  return createPortal(
    <Modal
      onClose={onClose}
      title={proxy ? "Edit proxy" : "New proxy"}
      maxWidth="max-w-md"
      zClass="z-[60]"
    >
      <form
        onSubmit={(e) => {
          // Opened from the host/group form: React submit events bubble through portals.
          e.stopPropagation();
          void handleSubmit(onSubmit)(e);
        }}
        className="space-y-4"
      >
        <fieldset disabled={!hydrated} className="min-w-0 space-y-4">
          <FormInput
            name="name"
            label="Name"
            placeholder="Office SOCKS"
            control={control}
            required
          />
          <FormSelect
            name="kind"
            label="Type"
            control={control}
            options={Object.entries(PROXY_KIND_LABELS).map(
              ([value, label]) => ({ value, label }),
            )}
          />
          {kind === "command" ? (
            <div>
              <FormInput
                name="command"
                label="Command"
                description="%h host · %p port · %r user"
                placeholder="cloudflared access ssh --hostname %h"
                control={control}
                required
              />
              <p className="mt-2 text-xs text-amber-400">
                Each device asks before running this command.
              </p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-[1fr_6rem] gap-2">
                <FormInput
                  name="host"
                  label="Address"
                  placeholder="proxy.example.com"
                  control={control}
                  required
                />
                <FormInput
                  name="port"
                  label="Port"
                  placeholder={String(DEFAULT_PROXY_PORT[kind])}
                  control={control}
                />
              </div>
              <FormInput
                name="username"
                label="Username"
                placeholder="Optional"
                control={control}
              />
              <div>
                <FormInput
                  name="password"
                  label="Password"
                  type="password"
                  placeholder={
                    removePassword
                      ? "Saved password will be removed"
                      : proxy && storedPassword
                        ? "Leave empty to keep"
                        : "Optional"
                  }
                  control={control}
                />
                {proxy && storedPassword && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setRemovePassword((r) => !r)}
                  >
                    {removePassword ? "Keep saved" : "Remove saved"}
                  </Button>
                )}
              </div>
            </>
          )}
        </fieldset>
        {error && <p className="text-sm text-red-500">{error}</p>}
        <div className="flex justify-end gap-3">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={!hydrated || formState.isSubmitting}
          >
            Save
          </Button>
        </div>
      </form>
    </Modal>,
    document.body,
  );
}
