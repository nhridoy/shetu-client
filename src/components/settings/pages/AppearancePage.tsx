import { CheckCircleIcon } from "@phosphor-icons/react";
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from "@/components/settings/ui";
import Select from "@/components/ui/Select";
import Slider from "@/components/ui/Slider";
import { cn } from "@/lib/common/utils";
import { FONT_FAMILIES, FONT_SIZE } from "@/lib/settings/options";
import { resolveTerminalTheme } from "@/lib/terminal/colorSchemes";
import { useSettingsStore } from "@/stores/settings/settingsStore";
import {
  type Theme,
  terminalThemeFor,
  themes,
  useThemeStore,
} from "@/stores/themeStore";
import TerminalColors from "./TerminalColors";

const FONT_OPTIONS = FONT_FAMILIES.map((f) => ({ value: f, label: f }));

/** A theme as a tiny terminal: prompt, a command and its ANSI palette. */
function ThemeCard({
  id,
  active,
  onPick,
}: {
  id: Theme;
  active: boolean;
  onPick: () => void;
}) {
  const t = terminalThemeFor(id);
  return (
    <button
      type="button"
      data-theme-id={id}
      aria-label={themes[id].name}
      aria-pressed={active}
      onClick={onPick}
      className={cn(
        "overflow-hidden rounded-lg border text-left transition-colors cursor-default",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500",
        active
          ? "border-primary-500 ring-2 ring-primary-500/30"
          : "border-dark-700 hover:border-dark-500",
      )}
    >
      <div
        className="h-16 px-2.5 py-2 font-mono text-[10px] leading-4"
        style={{ background: t.background, color: t.foreground }}
      >
        <div className="truncate">
          <span style={{ color: t.green }}>user@prod</span>
          <span style={{ color: t.blue }}>:~</span>$ ls
        </div>
        <div className="mt-2 flex gap-1">
          {[t.red, t.yellow, t.green, t.blue, t.magenta, t.cyan].map((c) => (
            <span
              key={c}
              className="h-2 w-2 rounded-full"
              style={{ background: c }}
            />
          ))}
        </div>
      </div>
      <div className="flex items-center justify-between border-t border-dark-700 bg-dark-900 px-2.5 py-1.5">
        <span className="truncate text-xs text-white">{themes[id].name}</span>
        {active && (
          <CheckCircleIcon
            size={14}
            weight="fill"
            className="shrink-0 text-primary-500"
            aria-hidden="true"
          />
        )}
      </div>
    </button>
  );
}

export default function AppearancePage() {
  const currentTheme = useThemeStore((s) => s.currentTheme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const fontFamily = useSettingsStore((s) => s.settings.fontFamily);
  const fontSize = useSettingsStore((s) => s.settings.fontSize);
  const updateSetting = useSettingsStore((s) => s.updateSetting);
  const terminalScheme = useSettingsStore((s) => s.settings.terminalScheme);
  const customSchemes = useSettingsStore((s) => s.settings.customSchemes);
  const term = resolveTerminalTheme(
    currentTheme,
    terminalScheme,
    customSchemes,
  );

  return (
    <SettingsPage
      title="Appearance"
      description="Colours and type for the app and its terminals."
    >
      <SettingsGroup title="Theme">
        <div
          data-setting="theme"
          className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 xl:grid-cols-4"
        >
          {(Object.keys(themes) as Theme[]).map((id) => (
            <ThemeCard
              key={id}
              id={id}
              active={currentTheme === id}
              onPick={() => void setTheme(id)}
            />
          ))}
        </div>
      </SettingsGroup>

      <TerminalColors />

      <SettingsGroup title="Font">
        <SettingsRow
          id="fontFamily"
          title="Font family"
          htmlFor="font-family"
          description="Used in terminals and the editor."
        >
          <Select
            id="font-family"
            value={fontFamily}
            options={FONT_OPTIONS}
            onValueChange={(v) => void updateSetting("fontFamily", v)}
            className="w-48"
          />
        </SettingsRow>
        <SettingsRow id="fontSize" title="Font size" htmlFor="font-size">
          <Slider
            id="font-size"
            value={fontSize}
            onValueChange={(v) => void updateSetting("fontSize", v)}
            min={FONT_SIZE.min}
            max={FONT_SIZE.max}
            step={1}
            className="w-40"
          />
          <span className="w-10 text-right text-xs tabular-nums text-dark-400">
            {fontSize} px
          </span>
        </SettingsRow>
        <div className="p-4">
          <div
            data-font-preview
            className="rounded-lg border border-dark-800 px-4 py-3 leading-relaxed"
            style={{
              background: term.background,
              color: term.foreground,
              fontFamily: `"${fontFamily}", monospace`,
              fontSize: `${fontSize}px`,
            }}
          >
            <div>
              <span style={{ color: term.green }}>deploy@web-01</span>
              <span style={{ color: term.blue }}>:~/app</span>$ git status
            </div>
            <div>
              On branch <span style={{ color: term.cyan }}>main</span>
            </div>
            <div style={{ color: term.red }}>modified: src/server.ts</div>
          </div>
        </div>
      </SettingsGroup>
    </SettingsPage>
  );
}
