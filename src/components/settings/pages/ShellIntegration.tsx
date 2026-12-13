import { CopyIcon } from "@phosphor-icons/react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useState } from "react";
import { toast } from "sonner";
import { SettingsGroup, SettingsRow } from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Switch from "@/components/ui/Switch";
import { clearCommandHistory } from "@/lib/terminal/commandHistory";
import { useSettingsStore } from "@/stores/settings/settingsStore";

/**
 * Lines for the end of the remote shell's rc file that mark prompts with OSC 133. The input
 * mark is re-added by a hook that runs last, since prompt frameworks rebuild the prompt each
 * time; the guards keep a second `source` from doubling the marks.
 */
export const SETUP = {
  bash: [
    `__shetu_mark() { local s=$?; printf '\\e]133;D;%s\\a\\e]133;A\\a' "$s"; return $s; }`,
    `__shetu_input() { [[ $PS1 == *'133;B'* ]] || PS1+='\\[\\e]133;B\\a\\]'; }`,
    // Hooks may be a list (bash 5.1+) or one string; newlines keep a trailing ";" valid.
    `if [[ \${PROMPT_COMMAND[*]} != *__shetu_mark* ]]; then`,
    `  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then PROMPT_COMMAND=(__shetu_mark "\${PROMPT_COMMAND[@]}" __shetu_input)`,
    `  else PROMPT_COMMAND="__shetu_mark`,
    `\${PROMPT_COMMAND:+$PROMPT_COMMAND`,
    `}__shetu_input"; fi`,
    `fi`,
    `[[ $PS0 == *'133;C'* ]] || PS0+='\\e]133;C\\a'`,
  ].join("\n"),
  zsh: [
    `__shetu_precmd() { print -n "\\e]133;D;$?\\a\\e]133;A\\a"; }`,
    `__shetu_preexec() { print -n "\\e]133;C\\a"; }`,
    `__shetu_input() { [[ $PS1 == *'133;B'* ]] || PS1+=$'%{\\e]133;B\\a%}'; }`,
    `(( $precmd_functions[(I)__shetu_precmd] )) || precmd_functions=(__shetu_precmd $precmd_functions __shetu_input)`,
    `(( $preexec_functions[(I)__shetu_preexec] )) || preexec_functions+=(__shetu_preexec)`,
    // A right-side prompt left on the row would be read as part of the command.
    `setopt transient_rprompt`,
  ].join("\n"),
} as const;

const SHELLS = [
  { shell: "bash", file: "~/.bashrc (bash 4.4 or later)" },
  { shell: "zsh", file: "~/.zshrc" },
] as const;

export default function ShellIntegration() {
  const enabled = useSettingsStore((st) => st.settings.autosuggestEnabled);
  const updateSetting = useSettingsStore((st) => st.updateSetting);
  const [clearing, setClearing] = useState(false);

  const copy = (text: string) =>
    writeText(text).then(
      () => toast.success("Copied"),
      (e) => toast.error(`Couldn't copy: ${String(e)}`),
    );
  const clear = async () => {
    setClearing(false);
    try {
      await clearCommandHistory();
      toast.success("Command history cleared");
    } catch (e) {
      toast.error(`Couldn't clear command history: ${String(e)}`);
    }
  };

  return (
    <SettingsGroup title="Shell integration">
      <SettingsRow
        id="autosuggestEnabled"
        title="Suggest commands from history"
        htmlFor="autosuggest-enabled"
        description="Shows the rest of a command you ran before on the same host, or of a one-line snippet without variables, dimmed after the cursor. Press → to take it. Works once the shell marks its prompts (below)."
      >
        <Switch
          id="autosuggest-enabled"
          checked={enabled}
          onCheckedChange={(on) => void updateSetting("autosuggestEnabled", on)}
        />
      </SettingsRow>
      <SettingsRow
        id="commandHistory"
        title="Command history"
        description="Kept on this device, encrypted, up to 500 commands per host. Commands starting with a space and ones the shell couldn't find aren't kept."
      >
        <Button variant="secondary" size="sm" onClick={() => setClearing(true)}>
          Clear command history
        </Button>
      </SettingsRow>
      <SettingsRow
        id="shellSetup"
        title="Marking prompts"
        description="Lets the terminal know where each command starts, for suggestions and for jumping between commands (Previous / Next command shortcuts). fish 4.3 and later already do this. For bash or zsh, add these lines at the end of the host's shell setup file."
        stacked
      >
        <div className="space-y-3">
          {SHELLS.map(({ shell, file }) => (
            <div key={shell} className="space-y-1">
              <div className="flex items-center justify-between text-xs text-dark-400">
                <span>{file}</span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Copy ${shell} setup`}
                  onClick={() => void copy(SETUP[shell])}
                >
                  <CopyIcon />
                </Button>
              </div>
              <pre className="overflow-x-auto rounded border border-dark-700 bg-dark-900 p-2 font-mono text-xs">
                {SETUP[shell]}
              </pre>
            </div>
          ))}
        </div>
      </SettingsRow>
      <ConfirmDialog
        open={clearing}
        title="Clear command history"
        message="Forget every command kept for suggestions, on every host? This can't be undone."
        confirmLabel="Clear history"
        destructive
        onConfirm={() => void clear()}
        onCancel={() => setClearing(false)}
      />
    </SettingsGroup>
  );
}
