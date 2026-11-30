import { ArrowDownIcon, ArrowUpIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import {
  type Control,
  Controller,
  type FieldValues,
  useWatch,
} from "react-hook-form";
import { FormSelect } from "@/components/ui/forms/FormSelect";
import Select from "@/components/ui/Select";

export const MAX_JUMPS = 8;

interface Props {
  value: string[];
  onChange: (value: string[]) => void;
  candidates: { id: string; name: string }[];
  /** The end of the route preview. */
  target?: string;
}

/** `You → a → b → target`, naming hops that no longer exist. */
export function routePreview(
  ids: string[],
  names: Map<string, string>,
  target = "this host",
): string {
  return [
    "You",
    ...ids.map((id) => names.get(id) ?? "missing host"),
    target,
  ].join(" → ");
}

/** An ordered list of jump hosts: add, reorder, remove, no repeats. */
export default function JumpChainEditor({
  value,
  onChange,
  candidates,
  target,
}: Props) {
  const names = new Map(candidates.map((c) => [c.id, c.name]));
  const move = (from: number, to: number) => {
    const next = [...value];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next);
  };
  const offered = candidates.filter((c) => !value.includes(c.id));

  // A removed hop or a picker with nothing left takes focus with it; keep it in the editor.
  const root = useRef<HTMLDivElement>(null);
  const refocus = useRef<number | null>(null);
  useEffect(() => {
    const at = refocus.current;
    if (at === null) return;
    refocus.current = null;
    const removes =
      root.current?.querySelectorAll<HTMLElement>("[data-hop-remove]");
    (
      removes?.[Math.min(at, removes.length - 1)] ??
      root.current?.querySelector<HTMLElement>("[data-jump-add] button") ??
      document.getElementById("jumpMode")
    )?.focus();
  });
  const iconButton =
    "rounded p-1 text-dark-400 hover:bg-dark-700 hover:text-white disabled:opacity-30";
  return (
    <div ref={root} className="space-y-2">
      {value.length > 0 && (
        <ol className="space-y-1">
          {value.map((id, i) => {
            const name = names.get(id) ?? "missing host";
            return (
              <li
                // Broken entries all read "" (missing host), so they need their own keys.
                key={id || `missing-${i}`}
                className="flex items-center gap-2 rounded-lg bg-dark-800 px-2 py-1 text-sm text-white"
              >
                <span className="w-4 text-xs text-dark-400">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <button
                  type="button"
                  aria-label={`Move ${name} up`}
                  disabled={i === 0}
                  onClick={() => move(i, i - 1)}
                  className={iconButton}
                >
                  <ArrowUpIcon size={14} />
                </button>
                <button
                  type="button"
                  aria-label={`Move ${name} down`}
                  disabled={i === value.length - 1}
                  onClick={() => move(i, i + 1)}
                  className={iconButton}
                >
                  <ArrowDownIcon size={14} />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  data-hop-remove
                  onClick={() => {
                    refocus.current = i;
                    onChange(value.filter((_, j) => j !== i));
                  }}
                  className={iconButton}
                >
                  <XIcon size={14} />
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {value.length < MAX_JUMPS && offered.length > 0 && (
        <div data-jump-add>
          <Select
            value=""
            placeholder="Add jump host…"
            options={offered.map((c) => ({ value: c.id, label: c.name }))}
            onValueChange={(id) => {
              // The picker goes away once nothing is left to add.
              if (value.length + 1 >= MAX_JUMPS || offered.length === 1)
                refocus.current = value.length;
              onChange([...value, id]);
            }}
          />
        </div>
      )}
      {value.length > 0 && (
        <p data-route-preview className="text-xs text-dark-300">
          {routePreview(value, names, target)}
        </p>
      )}
    </div>
  );
}

/** The "Jump hosts" select (inherit / custom / none) with the list editor for custom. */
export function JumpHostsField<T extends FieldValues>({
  control: typedControl,
  inheritLabel,
  inheritedLine,
  candidates,
  target,
}: {
  control: Control<T>;
  inheritLabel: string;
  inheritedLine?: string;
  candidates: { id: string; name: string }[];
  target: string;
}) {
  const control = typedControl as unknown as Control<FieldValues>;
  const mode = useWatch({ control, name: "jumpMode" });
  return (
    <div>
      <FormSelect
        name="jumpMode"
        label="Jump hosts"
        control={control}
        options={[
          { value: "inherit", label: inheritLabel },
          { value: "custom", label: "Custom" },
          { value: "none", label: "No jump host" },
        ]}
      />
      {mode === "inherit" && inheritedLine && (
        <p className="mt-1 text-xs text-dark-300">{inheritedLine}</p>
      )}
      {mode === "custom" && (
        <Controller
          control={control}
          name="jumpChain"
          render={({ field, fieldState }) => (
            <div className="mt-2">
              <JumpChainEditor
                value={field.value ?? []}
                onChange={field.onChange}
                candidates={candidates}
                target={target}
              />
              {fieldState.error && (
                <p role="alert" className="mt-1 text-xs text-red-400">
                  {fieldState.error.message}
                </p>
              )}
            </div>
          )}
        />
      )}
      <p className="mt-1 text-xs text-dark-500">
        Each jump host uses its own SSH login and host-key check.
      </p>
    </div>
  );
}
