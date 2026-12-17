import {
  ClockCounterClockwiseIcon,
  FileIcon,
  FileTextIcon,
  FolderIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/common/utils";
import type { Suggestion } from "@/lib/terminal/suggestions";

const ICONS = {
  history: ClockCounterClockwiseIcon,
  snippet: FileTextIcon,
  command: TerminalWindowIcon,
  folder: FolderIcon,
  file: FileIcon,
};

const LABELS = {
  history: "History",
  snippet: "Snippet",
  command: "Command",
  folder: "Folder",
  file: "File",
};

export interface SuggestMenuProps {
  /** The list's id; rows are `<id>-<index>`, so the terminal can point at the highlighted one. */
  id: string;
  items: Suggestion[];
  /** Room left in the pane, in pixels. */
  maxHeight?: number;
  selected: number;
  /** What was typed; shown in bold at the start of each row. */
  typed: string;
  fontFamily?: string;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}

/** The list of suggested commands drawn at the terminal cursor. */
export default function SuggestMenu({
  id,
  items,
  maxHeight,
  selected,
  typed,
  fontFamily,
  onPick,
  onHover,
}: SuggestMenuProps) {
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    list.current?.children[selected]?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      style={maxHeight === undefined ? undefined : { maxHeight }}
      aria-label="Command suggestions"
      // Keeps keyboard focus in the terminal while a row is clicked.
      onMouseDown={(e) => e.preventDefault()}
      className="max-h-[232px] w-max min-w-[280px] max-w-[480px] overflow-y-auto rounded-lg border border-dark-700/60 bg-dark-900 p-1 shadow-xl shadow-black/40"
    >
      {items.map((item, i) => {
        const Icon = ICONS[item.source];
        return (
          <div
            key={item.text}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === selected}
            tabIndex={-1}
            onMouseEnter={() => onHover(i)}
            onClick={() => onPick(i)}
            onKeyDown={() => {}}
            className={cn(
              "flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-sm",
              i === selected
                ? "bg-primary-600 text-primary-text"
                : "text-dark-300",
            )}
          >
            <Icon
              aria-label={LABELS[item.source]}
              className="h-3.5 w-3.5 shrink-0 opacity-70"
            />
            <span className="truncate whitespace-pre" style={{ fontFamily }}>
              {item.label === undefined ? (
                <>
                  <span className="font-semibold">{typed}</span>
                  {item.text.slice(typed.length)}
                </>
              ) : (
                <>
                  <span className="font-semibold">
                    {item.label.slice(0, item.bold)}
                  </span>
                  {item.label.slice(item.bold)}
                </>
              )}
            </span>
            {item.detail && (
              <span className="ml-auto shrink-0 truncate pl-6 text-xs opacity-60">
                {item.detail}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
