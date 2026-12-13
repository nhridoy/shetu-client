import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from "@/components/settings/ui";
import Select from "@/components/ui/Select";
import Slider from "@/components/ui/Slider";
import Switch from "@/components/ui/Switch";
import { cn } from "@/lib/common/utils";
import { SCROLLBACK } from "@/lib/settings/options";
import {
  type AppSettings,
  type BellStyle,
  type CursorStyle,
  useSettingsStore,
} from "@/stores/settings/settingsStore";
import KeywordHighlighting from "./KeywordHighlighting";
import ShellIntegration from "./ShellIntegration";

const CURSORS: { value: CursorStyle; label: string; glyph: string }[] = [
  { value: "block", label: "Block", glyph: "█" },
  { value: "underline", label: "Underline", glyph: "▁" },
  { value: "bar", label: "Bar", glyph: "▏" },
];

const BELL_OPTIONS = [
  { value: "none", label: "None" },
  { value: "sound", label: "Sound" },
  { value: "visual", label: "Visual flash" },
];

export default function TerminalPage() {
  const s = useSettingsStore((st) => st.settings);
  const updateSetting = useSettingsStore((st) => st.updateSetting);
  const set = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) =>
    void updateSetting(key, value);

  return (
    <SettingsPage
      title="Terminal"
      description="How terminals look and behave. New sessions pick up changes."
    >
      <SettingsGroup title="Cursor">
        <SettingsRow id="cursorStyle" title="Cursor style">
          <fieldset
            aria-label="Cursor style"
            className="flex rounded-md border border-dark-700 bg-dark-950 p-0.5"
          >
            {CURSORS.map((c) => (
              <button
                key={c.value}
                type="button"
                data-cursor-style={c.value}
                aria-pressed={s.cursorStyle === c.value}
                onClick={() => set("cursorStyle", c.value)}
                className={cn(
                  "flex h-6 items-center gap-1.5 rounded px-2.5 text-xs cursor-default",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500",
                  s.cursorStyle === c.value
                    ? "bg-dark-700 text-white"
                    : "text-dark-400 hover:text-white",
                )}
              >
                <span aria-hidden="true" className="font-mono text-primary-400">
                  {c.glyph}
                </span>
                {c.label}
              </button>
            ))}
          </fieldset>
        </SettingsRow>
        <SettingsRow
          id="cursorBlink"
          title="Blinking cursor"
          htmlFor="cursor-blink"
        >
          <Switch
            id="cursor-blink"
            checked={s.cursorBlink}
            onCheckedChange={(on) => set("cursorBlink", on)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Behaviour">
        <SettingsRow
          id="scrollback"
          title="Scrollback"
          htmlFor="scrollback"
          description="Lines each terminal keeps for scrolling back. More lines use more memory."
        >
          <Slider
            id="scrollback"
            value={s.scrollback}
            onValueChange={(v) => set("scrollback", v)}
            min={SCROLLBACK.min}
            max={SCROLLBACK.max}
            step={SCROLLBACK.step}
            className="w-40"
          />
          <span className="w-24 text-right text-xs tabular-nums text-dark-400">
            {s.scrollback.toLocaleString()} lines
          </span>
        </SettingsRow>
        <SettingsRow
          id="bellStyle"
          title="Bell"
          htmlFor="bell-style"
          description="What happens when a program rings the terminal bell."
        >
          <Select
            id="bell-style"
            value={s.bellStyle}
            options={BELL_OPTIONS}
            onValueChange={(v) => set("bellStyle", v as BellStyle)}
            className="w-40"
          />
        </SettingsRow>
      </SettingsGroup>

      <KeywordHighlighting />

      <ShellIntegration />

      <SettingsGroup title="Session recording">
        <SettingsRow
          id="recordTerminalOutput"
          title="Record terminal output"
          htmlFor="record-terminal-output"
          description="Record terminal output on this device. Output can contain secrets; recordings sync encrypted to your other devices. New sessions only."
        >
          <Switch
            id="record-terminal-output"
            checked={s.recordTerminalOutput}
            onCheckedChange={(on) => set("recordTerminalOutput", on)}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
