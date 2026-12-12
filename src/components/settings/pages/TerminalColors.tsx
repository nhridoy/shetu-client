import { useRef, useState } from "react";
import { SettingsGroup, SettingsRow } from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Input from "@/components/ui/Input";
import Select from "@/components/ui/Select";
import {
  COLOR_KEYS,
  type ColorScheme,
  isColorScheme,
  MAX_SCHEME_NAME,
  MAX_SCHEMES,
  parseITermColors,
  parseWindowsTerminal,
  resolveTerminalTheme,
  type SchemeColors,
} from "@/lib/terminal/colorSchemes";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import { type Theme, themes, useThemeStore } from "@/stores/themeStore";

type ColorKey = (typeof COLOR_KEYS)[number];
type Draft = SchemeColors & { id?: string };

const HEX = /^#[0-9a-f]{6}$/i;
// Scheme files are a few KB; a bigger file isn't one, and reading it could stall the app.
const MAX_IMPORT_BYTES = 1024 * 1024;
// "brightBlack" → "Bright black"
const label = (key: ColorKey) => {
  const words = key.replace(/([A-Z])/g, " $1").toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
};

function toHex(color: string): string {
  if (HEX.test(color)) return color.toLowerCase();
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color);
  if (!rgb) return "#000000";
  return `#${rgb
    .slice(1, 4)
    .map((n) => Number(n).toString(16).padStart(2, "0"))
    .join("")}`;
}

function problem(draft: Draft): string | null {
  if (!draft.name.trim()) return "Name the scheme.";
  if (draft.name.length > MAX_SCHEME_NAME)
    return `Use a name of at most ${MAX_SCHEME_NAME} characters.`;
  const bad = COLOR_KEYS.find((key) => !HEX.test(draft[key]));
  return bad ? `${label(bad)}: use a #rrggbb color.` : null;
}

/** Terminal palette apart from the app theme: built-in, custom, or imported. */
export default function TerminalColors() {
  const currentTheme = useThemeStore((s) => s.currentTheme);
  const choice = useSettingsStore((s) => s.settings.terminalScheme);
  const customs = useSettingsStore((s) => s.settings.customSchemes);
  const updateSetting = useSettingsStore((s) => s.updateSetting);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const fileRef = useRef<HTMLInputElement>(null);

  const chosen = customs.find((s) => `custom:${s.id}` === choice);
  const options = [
    { value: "", label: "Match app theme" },
    ...(Object.keys(themes) as Theme[]).map((id) => ({
      value: `theme:${id}`,
      label: themes[id].name,
    })),
    ...customs.map((s) => ({ value: `custom:${s.id}`, label: s.name })),
  ];

  // Both apply in memory at once; only writing them to disk is awaited.
  const save = (list: ColorScheme[], select: string) =>
    Promise.all([
      updateSetting("customSchemes", list),
      updateSetting("terminalScheme", select),
    ]);

  const startNew = () => {
    const shown = resolveTerminalTheme(currentTheme, choice, customs);
    const colors = Object.fromEntries(
      COLOR_KEYS.map((key) => [
        key,
        toHex(key === "selection" ? shown.selectionBackground : shown[key]),
      ]),
    ) as Omit<SchemeColors, "name">;
    setStatus(null);
    setDraft({ ...colors, name: "" });
  };

  const saveDraft = async () => {
    if (!draft || problem(draft)) return;
    const { id, ...colors } = draft;
    const scheme = {
      ...colors,
      name: colors.name.trim(),
      id: id ?? crypto.randomUUID(),
    };
    // The latest list, not this render's: another save may have landed meanwhile.
    const current = useSettingsStore.getState().settings.customSchemes;
    const editing = id !== undefined && current.some((s) => s.id === id);
    if (!editing && current.length >= MAX_SCHEMES) {
      setStatus({
        ok: false,
        text: `You can keep up to ${MAX_SCHEMES} schemes.`,
      });
      return;
    }
    const list = editing
      ? current.map((s) => (s.id === id ? scheme : s))
      : [...current, scheme];
    await save(list, `custom:${scheme.id}`);
    // A draft started while this one was being written stays open.
    setDraft((open) => (open === draft ? null : open));
  };

  const importFile = async (file: File) => {
    setDraft(null);
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new Error("is larger than 1 MB");
      const text = await file.text();
      const parsed =
        file.name.toLowerCase().endsWith(".itermcolors") ||
        text.trimStart().startsWith("<")
          ? [
              parseITermColors(
                text,
                file.name.replace(/\.[^.]+$/, "").slice(0, MAX_SCHEME_NAME),
              ),
            ]
          : parseWindowsTerminal(text);
      const current = useSettingsStore.getState().settings.customSchemes;
      if (current.length + parsed.length > MAX_SCHEMES)
        throw new Error(`would go over the ${MAX_SCHEMES}-scheme limit`);
      const added = parsed.map((s) => ({ ...s, id: crypto.randomUUID() }));
      // The same check settings.json and backups get, so nothing saved vanishes on restart.
      if (!added.every(isColorScheme))
        throw new Error("has a color or name that can't be used");
      await save([...current, ...added], `custom:${added[0].id}`);
      setStatus({
        ok: true,
        text: `Imported ${added.map((s) => s.name).join(", ")}.`,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setStatus({ ok: false, text: `${file.name} ${reason}.` });
    }
  };

  const remove = async () => {
    setDeleting(false);
    setDraft(null);
    if (!chosen) return;
    await save(
      customs.filter((s) => s.id !== chosen.id),
      "",
    );
  };

  const issue = draft && problem(draft);

  return (
    <SettingsGroup title="Terminal colors">
      <SettingsRow
        id="terminalScheme"
        title="Color scheme"
        htmlFor="terminal-scheme"
        description="Terminal colors can follow the app theme or use their own palette."
      >
        <Select
          id="terminal-scheme"
          value={chosen || choice.startsWith("theme:") ? choice : ""}
          options={options}
          onValueChange={(v) => void updateSetting("terminalScheme", v)}
          className="w-48"
        />
      </SettingsRow>
      <SettingsRow
        id="customSchemes"
        title="Custom schemes"
        description="Make your own, or import iTerm2 (.itermcolors) and Windows Terminal (.json) schemes."
      >
        <input
          ref={fileRef}
          id="terminal-scheme-file"
          type="file"
          accept=".itermcolors,.json,application/json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void importFile(file);
          }}
        />
        <div className="flex gap-2">
          {chosen && (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setStatus(null);
                  setDraft({ ...chosen });
                }}
              >
                Edit
              </Button>
              <Button
                type="button"
                variant="soft-destructive"
                size="sm"
                onClick={() => setDeleting(true)}
              >
                Delete
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={startNew}
          >
            New scheme
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => fileRef.current?.click()}
          >
            Import…
          </Button>
        </div>
      </SettingsRow>
      {status && (
        <p
          role="status"
          className={`px-4 pb-3 text-xs ${status.ok ? "text-dark-400" : "text-danger-400"}`}
        >
          {status.text}
        </p>
      )}
      {draft && (
        <div className="space-y-3 border-t border-dark-800 p-4">
          <label
            htmlFor="scheme-name"
            className="block space-y-1 text-xs text-dark-400"
          >
            <span>Name</span>
            <Input
              id="scheme-name"
              value={draft.name}
              maxLength={MAX_SCHEME_NAME}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {COLOR_KEYS.map((key) => (
              <div key={key} className="flex items-center gap-1.5">
                <input
                  type="color"
                  aria-label={label(key)}
                  value={HEX.test(draft[key]) ? draft[key] : "#000000"}
                  onChange={(e) =>
                    setDraft({ ...draft, [key]: e.target.value })
                  }
                  className="h-6 w-6 shrink-0 cursor-default rounded border border-dark-700 bg-transparent"
                />
                <div className="min-w-0">
                  <div className="truncate text-[11px] text-dark-400">
                    {label(key)}
                  </div>
                  <Input
                    aria-label={`${label(key)} hex`}
                    value={draft[key]}
                    maxLength={7}
                    onChange={(e) =>
                      setDraft({ ...draft, [key]: e.target.value.trim() })
                    }
                    className="h-6 font-mono text-xs"
                  />
                </div>
              </div>
            ))}
          </div>
          <div
            data-scheme-preview
            className="rounded-lg border border-dark-800 px-3 py-2 font-mono text-xs"
            style={{ background: draft.background, color: draft.foreground }}
          >
            <span style={{ color: draft.green }}>user@prod</span>
            <span style={{ color: draft.blue }}>:~</span>$ ls{" "}
            <span style={{ color: draft.red }}>error.log</span>{" "}
            <span style={{ color: draft.yellow }}>notes.md</span>{" "}
            <span style={{ color: draft.magenta }}>build</span>{" "}
            <span style={{ color: draft.cyan }}>app.sh</span>
          </div>
          {issue && <p className="text-xs text-danger-400">{issue}</p>}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!!issue}
              onClick={() => void saveDraft()}
            >
              Save scheme
            </Button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={deleting}
        title="Delete color scheme"
        message={`Delete "${chosen?.name ?? ""}"? Terminals using it go back to the app theme.`}
        confirmLabel="Delete scheme"
        destructive
        onConfirm={() => void remove()}
        onCancel={() => setDeleting(false)}
      />
    </SettingsGroup>
  );
}
