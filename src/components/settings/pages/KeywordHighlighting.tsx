import { XIcon } from "@phosphor-icons/react";
import { SettingsGroup, SettingsRow } from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import Checkbox from "@/components/ui/Checkbox";
import Input from "@/components/ui/Input";
import Switch from "@/components/ui/Switch";
import {
  DEFAULT_HIGHLIGHT_RULES,
  type HighlightRule,
  MAX_HIGHLIGHT_RULES,
  MAX_PATTERN,
  ruleError,
} from "@/lib/terminal/highlight";
import { useSettingsStore } from "@/stores/settings/settingsStore";

const FLAGS = [
  { key: "regex", label: "Regex" },
  { key: "caseSensitive", label: "Match case" },
  { key: "notify", label: "Notify" },
] as const;

export default function KeywordHighlighting() {
  const enabled = useSettingsStore((st) => st.settings.highlightEnabled);
  const rules = useSettingsStore((st) => st.settings.highlightRules);
  const updateSetting = useSettingsStore((st) => st.updateSetting);
  // Read the store, not the render's copy: edits can land before a re-render.
  const save = (next: (current: HighlightRule[]) => HighlightRule[]) =>
    void updateSetting(
      "highlightRules",
      next(useSettingsStore.getState().settings.highlightRules),
    );
  const edit = (id: string, patch: Partial<HighlightRule>) =>
    save((all) => all.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  return (
    <SettingsGroup title="Keyword highlighting">
      <SettingsRow
        id="highlightEnabled"
        title="Highlight keywords"
        htmlFor="highlight-enabled"
        description="Color matching words in terminal output. The output itself isn't changed. Notify shows a notice when a finished line matches."
      >
        <Switch
          id="highlight-enabled"
          checked={enabled}
          onCheckedChange={(on) => void updateSetting("highlightEnabled", on)}
        />
      </SettingsRow>
      <SettingsRow id="highlightRules" title="Keywords" stacked>
        <div className="space-y-2">
          {rules.map((rule, i) => {
            const error = rule.regex ? ruleError(rule) : null;
            const n = i + 1;
            const errorId = `highlight-error-${rule.id}`;
            return (
              <div key={rule.id} className="space-y-1">
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    aria-label={`Color, keyword ${n}`}
                    value={rule.color}
                    onChange={(e) => edit(rule.id, { color: e.target.value })}
                    className="h-6 w-6 shrink-0 cursor-default rounded border border-dark-700 bg-transparent"
                  />
                  <Input
                    aria-label={`Keyword ${n}`}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? errorId : undefined}
                    value={rule.pattern}
                    maxLength={MAX_PATTERN}
                    placeholder="Word to highlight"
                    onChange={(e) => edit(rule.id, { pattern: e.target.value })}
                    className="h-7 flex-1 font-mono text-xs"
                  />
                  {FLAGS.map((f) => (
                    <span
                      key={f.key}
                      className="flex items-center gap-1 text-xs text-dark-400"
                    >
                      <Checkbox
                        aria-label={`${f.label}, keyword ${n}`}
                        checked={rule[f.key]}
                        onCheckedChange={(on) => edit(rule.id, { [f.key]: on })}
                      />
                      {f.label}
                    </span>
                  ))}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove keyword ${n}`}
                    onClick={() =>
                      save((all) => all.filter((r) => r.id !== rule.id))
                    }
                  >
                    <XIcon size={14} />
                  </Button>
                </div>
                {error && (
                  <p id={errorId} className="text-xs text-danger-400">
                    Not a valid expression: {error}
                  </p>
                )}
              </div>
            );
          })}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={rules.length >= MAX_HIGHLIGHT_RULES}
              onClick={() =>
                save((all) => [
                  ...all,
                  {
                    id: crypto.randomUUID(),
                    pattern: "",
                    regex: false,
                    caseSensitive: false,
                    color: "#22c55e",
                    notify: false,
                  },
                ])
              }
            >
              Add keyword
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() =>
                void updateSetting("highlightRules", DEFAULT_HIGHLIGHT_RULES)
              }
            >
              Restore defaults
            </Button>
          </div>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
