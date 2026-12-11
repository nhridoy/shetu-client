import { cn } from "@/lib/common/utils";

interface SwitchProps {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}

/** On/off control for settings that apply immediately. */
export default function Switch({
  checked = false,
  onCheckedChange,
  disabled = false,
  id,
  className,
  ...aria
}: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-default",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 focus-visible:ring-offset-dark-900",
        "disabled:cursor-not-allowed disabled:opacity-50",
        checked
          ? "bg-primary-500 border-primary-500"
          : "bg-dark-700 border-dark-600",
        className,
      )}
      {...aria}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block h-4 w-4 rounded-full shadow transition-transform",
          // Theme tokens, not white: some themes use a near-white primary.
          checked
            ? "translate-x-4 bg-primary-text"
            : "translate-x-0.5 bg-dark-400",
        )}
      />
    </button>
  );
}
