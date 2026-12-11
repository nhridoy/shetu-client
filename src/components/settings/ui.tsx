import type { ReactNode } from "react";
import { cn } from "@/lib/common/utils";

/** One settings category: a title, a one-line description, then its groups. */
export function SettingsPage({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-8 px-8 pt-8 pb-16">
      <header>
        <h2 className="text-xl font-semibold tracking-tight text-white">
          {title}
        </h2>
        {description && (
          <p className="mt-1 text-sm text-dark-400">{description}</p>
        )}
      </header>
      {children}
    </div>
  );
}

/** A labelled card of rows. `danger` tints it for irreversible actions. */
export function SettingsGroup({
  title,
  description,
  actions,
  danger = false,
  children,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      {(title || actions) && (
        <div className="flex items-end justify-between gap-4 px-1">
          <div className="min-w-0">
            {title && (
              <h3
                className={cn(
                  "text-xs font-semibold uppercase tracking-wider",
                  danger ? "text-danger-400" : "text-dark-400",
                )}
              >
                {title}
              </h3>
            )}
            {description && (
              <p className="mt-1 text-xs text-dark-500">{description}</p>
            )}
          </div>
          {actions && (
            <div className="flex shrink-0 items-center gap-1">{actions}</div>
          )}
        </div>
      )}
      <div
        className={cn(
          "divide-y rounded-xl border bg-dark-900",
          danger
            ? "border-danger-600/40 divide-danger-600/20"
            : "border-dark-800 divide-dark-800",
        )}
      >
        {children}
      </div>
    </section>
  );
}

/**
 * Title and explanation on the left, control on the right. `id` ties the row to the
 * search index (sections.ts); `stacked` puts wide content (forms, lists) underneath.
 */
export function SettingsRow({
  id,
  title,
  description,
  htmlFor,
  stacked = false,
  children,
}: {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  stacked?: boolean;
  children?: ReactNode;
}) {
  const label = htmlFor ? (
    <label htmlFor={htmlFor} className="block text-sm text-white">
      {title}
    </label>
  ) : (
    <p className="text-sm text-white">{title}</p>
  );
  return (
    <div
      data-setting={id}
      className={cn(
        "px-4 py-3.5",
        !stacked && "flex items-center justify-between gap-6",
      )}
    >
      <div className="min-w-0 flex-1">
        {label}
        {description && (
          <p className="mt-0.5 text-xs leading-relaxed text-dark-400">
            {description}
          </p>
        )}
      </div>
      {children &&
        (stacked ? (
          <div className="mt-3">{children}</div>
        ) : (
          <div className="flex shrink-0 items-center gap-2">{children}</div>
        ))}
    </div>
  );
}
