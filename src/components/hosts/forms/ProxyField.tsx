import { useEffect, useState } from "react";
import { type Control, type FieldValues, useController } from "react-hook-form";
import ProxyModal from "@/components/proxies/ProxyModal";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import Select from "@/components/ui/Select";
import { useProxyStore } from "@/stores/proxies/proxyStore";

const NEW = "__new__";

/** The Proxy select: inherit / no proxy / a saved proxy / + New proxy. */
export function ProxyField<T extends FieldValues>({
  control: typedControl,
  inheritLabel,
  inheritedLine,
  vaultId,
}: {
  control: Control<T>;
  inheritLabel: string;
  inheritedLine?: string;
  vaultId: string | null;
}) {
  const control = typedControl as unknown as Control<FieldValues>;
  const mode = useController({ control, name: "proxyMode" });
  const id = useController({ control, name: "proxyId" });
  const proxies = useProxyStore((s) => s.proxies);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (vaultId) void useProxyStore.getState().fetchProxies(vaultId);
  }, [vaultId]);

  const choose = (value: string) => {
    if (value === NEW) return setCreating(true);
    const saved = value !== "inherit" && value !== "none";
    mode.field.onChange(saved ? "saved" : value);
    id.field.onChange(saved ? value : "");
  };
  const listed = proxies.filter((p) => !vaultId || p.vaultId === vaultId);
  const selected =
    mode.field.value === "saved" ? id.field.value : mode.field.value;
  const missing =
    mode.field.value === "saved" &&
    !listed.some((p) => p.id === id.field.value);

  return (
    <Field data-invalid={!!id.fieldState.error}>
      <FieldLabel htmlFor="proxyMode">Proxy</FieldLabel>
      <Select
        id="proxyMode"
        value={selected}
        onValueChange={choose}
        options={[
          { value: "inherit", label: inheritLabel },
          { value: "none", label: "No proxy" },
          ...listed.map((p) => ({ value: p.id, label: p.name })),
          ...(missing
            ? [{ value: id.field.value, label: "Missing proxy" }]
            : []),
          { value: NEW, label: "+ New proxy" },
        ]}
      />
      {mode.field.value === "inherit" && inheritedLine && (
        <p className="text-xs text-dark-300">{inheritedLine}</p>
      )}
      {id.fieldState.error && <FieldError errors={[id.fieldState.error]} />}
      {creating && (
        <ProxyModal
          onClose={() => setCreating(false)}
          onSaved={(saved) => {
            mode.field.onChange("saved");
            id.field.onChange(saved);
          }}
        />
      )}
    </Field>
  );
}
