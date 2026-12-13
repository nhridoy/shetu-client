import { useState } from "react";
import { toast } from "sonner";
import { SettingsGroup, SettingsRow } from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Switch from "@/components/ui/Switch";
import { clearCommandHistory } from "@/lib/terminal/commandHistory";
import { useSettingsStore } from "@/stores/settings/settingsStore";

export default function ShellIntegration() {
  const enabled = useSettingsStore((st) => st.settings.autosuggestEnabled);
  const installed = useSettingsStore(
    (st) => st.settings.suggestInstalledCommands,
  );
  const updateSetting = useSettingsStore((st) => st.updateSetting);
  const [clearing, setClearing] = useState(false);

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
    <SettingsGroup title="Command suggestions">
      <SettingsRow
        id="autosuggestEnabled"
        title="Suggest commands as you type"
        htmlFor="autosuggest-enabled"
        description="Lists commands at the cursor: ones you ran on this host and others, your one-line snippets, and common commands. ↑/↓ choose, Tab takes it, Esc closes the list. Works in any shell. Nothing typed at a hidden prompt, like a password, is saved."
      >
        <Switch
          id="autosuggest-enabled"
          checked={enabled}
          onCheckedChange={(on) => void updateSetting("autosuggestEnabled", on)}
        />
      </SettingsRow>
      <SettingsRow
        id="suggestInstalledCommands"
        title="Suggest every installed program"
        htmlFor="suggest-installed-commands"
        description="Off: the first word offers about 160 common commands, each with a description. On: also every program installed where the shell runs (local, or the SSH server's bin folders), like claude or kubectl."
      >
        <Switch
          id="suggest-installed-commands"
          checked={installed}
          disabled={!enabled}
          onCheckedChange={(on) =>
            void updateSetting("suggestInstalledCommands", on)
          }
        />
      </SettingsRow>
      <SettingsRow
        id="commandHistory"
        title="Command history"
        description="Kept on this device, encrypted, up to 500 commands per host, only while suggestions are on. Commands starting with a space aren't kept."
      >
        <Button variant="secondary" size="sm" onClick={() => setClearing(true)}>
          Clear command history
        </Button>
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
