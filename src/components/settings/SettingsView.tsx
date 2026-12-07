import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/common/utils";
import { useAuthStore } from "@/stores/auth/authStore";
import AboutPage from "./pages/AboutPage";
import AccountPage from "./pages/AccountPage";
import AppearancePage from "./pages/AppearancePage";
import KeyboardPage from "./pages/KeyboardPage";
import SecurityPage from "./pages/SecurityPage";
import SshPage from "./pages/SshPage";
import TerminalPage from "./pages/TerminalPage";
import {
  type IndexEntry,
  SECTIONS,
  type SectionId,
  searchSettings,
} from "./sections";

const PAGES: Record<SectionId, () => React.ReactElement> = {
  account: AccountPage,
  security: SecurityPage,
  appearance: AppearancePage,
  terminal: TerminalPage,
  ssh: SshPage,
  keyboard: KeyboardPage,
  about: AboutPage,
};

const LABELS = Object.fromEntries(SECTIONS.map((s) => [s.id, s.label]));

const navItem =
  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500";

/** Settings: a category list (or search results) on the left, one page on the right. */
export default function SettingsView({ onClose }: { onClose: () => void }) {
  const serverAuthenticated = useAuthStore((s) => s.serverAuthenticated);
  const [section, setSection] = useState<SectionId>("account");
  const [query, setQuery] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const results = query.trim()
    ? searchSettings(query, serverAuthenticated)
    : null;

  const open = (entry: IndexEntry) => {
    setQuery("");
    setSection(entry.section);
    setFocusId(entry.id);
  };

  // A new page starts at its top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs per page change
  useLayoutEffect(() => {
    contentRef.current?.scrollTo?.({ top: 0 });
  }, [section]);

  // After a search jump: bring the row into view and flash it.
  useEffect(() => {
    if (!focusId) return;
    const el = contentRef.current?.querySelector<HTMLElement>(
      `[data-setting="${focusId}"]`,
    );
    el?.scrollIntoView?.({ block: "center" });
    // The results list just unmounted; keep keyboard users on the row they picked:
    // a shortcut's key button, else the first usable control, else the row itself.
    const controls = el?.querySelectorAll<HTMLElement>(
      "input:not([type='file']), select, textarea, button, [tabindex]:not([tabindex='-1'])",
    );
    const target =
      el?.querySelector<HTMLElement>("[data-cap]") ??
      [...(controls ?? [])].find(
        (c) => !c.matches(":disabled") && !c.closest("[hidden]"),
      );
    if (target) target.focus();
    else if (el) {
      el.tabIndex = -1;
      el.focus();
    }
    el?.animate?.(
      [
        {
          backgroundColor:
            "color-mix(in srgb, var(--color-primary-500) 18%, transparent)",
        },
        { backgroundColor: "transparent" },
      ],
      { duration: 1400, easing: "ease-out" },
    );
    setFocusId(null);
  }, [focusId]);

  const Page = PAGES[section];
  return (
    <div className="flex h-full w-full">
      <aside className="flex w-60 shrink-0 flex-col border-r border-dark-800 bg-dark-900">
        <p className="px-5 pt-5 pb-3 text-base font-semibold text-white">
          Settings
        </p>
        <div className="px-3 pb-3">
          <div className="relative">
            <MagnifyingGlassIcon
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-dark-500"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && results?.[0]) open(results[0]);
                // First Escape clears the search; the next one closes settings.
                if (e.key === "Escape" && query) {
                  e.stopPropagation();
                  setQuery("");
                }
              }}
              placeholder="Search settings"
              aria-label="Search settings"
              className="h-8 w-full rounded-md border border-dark-700 bg-dark-950 pr-2 pl-8 text-sm text-white placeholder:text-dark-500 focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500/40"
            />
          </div>
        </div>
        <nav
          aria-label="Settings"
          className="flex-1 space-y-px overflow-y-auto px-2 pb-3"
        >
          {results === null ? (
            SECTIONS.map(({ id, label, icon: Icon }) => {
              const active = id === section;
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setSection(id)}
                  className={cn(
                    navItem,
                    active
                      ? "bg-dark-800 text-white"
                      : "text-dark-300 hover:bg-dark-800/60 hover:text-white",
                  )}
                >
                  <Icon
                    size={16}
                    weight={active ? "fill" : "regular"}
                    className={active ? "text-primary-500" : "text-dark-400"}
                    aria-hidden="true"
                  />
                  {label}
                </button>
              );
            })
          ) : results.length === 0 ? (
            <p className="px-2.5 py-2 text-sm text-dark-400">
              No settings match “{query.trim()}”
            </p>
          ) : (
            results.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => open(entry)}
                className={cn(
                  navItem,
                  "flex-col items-start gap-0 text-dark-200 hover:bg-dark-800/60 hover:text-white",
                )}
              >
                <span className="truncate">{entry.title}</span>
                <span className="text-xs text-dark-500">
                  {LABELS[entry.section]}
                </span>
              </button>
            ))
          )}
        </nav>
      </aside>
      <div className="relative min-w-0 flex-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close settings"
          title="Close (Esc)"
          onClick={onClose}
          className="absolute top-4 right-4 z-10"
        >
          <XIcon size={14} weight="bold" aria-hidden="true" />
        </Button>
        <div ref={contentRef} className="h-full overflow-y-auto bg-dark-950">
          <Page />
        </div>
      </div>
    </div>
  );
}
