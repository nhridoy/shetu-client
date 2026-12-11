import { useState } from "react";
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from "@/components/settings/ui";
import Input from "@/components/ui/Input";
import Select from "@/components/ui/Select";
import Switch from "@/components/ui/Switch";
import {
  connectTimeoutValid,
  keepaliveValid,
  TERM_TYPES,
} from "@/lib/settings/options";
import {
  type AppSettings,
  type SshTerminalType,
  useSettingsStore,
} from "@/stores/settings/settingsStore";
import KnownHostsGroup from "./KnownHostsGroup";

const TERM_OPTIONS = TERM_TYPES.map((v) => ({ value: v, label: v }));

/** A whole-seconds field that only saves values passing `valid`. */
function SecondsRow({
  id,
  setting,
  title,
  help,
  error,
  valid,
}: {
  id: string;
  setting: "sshKeepaliveSecs" | "sshConnectTimeoutSecs";
  title: string;
  help: string;
  error: string;
  valid: (n: number) => boolean;
}) {
  const value = useSettingsStore((s) => s.settings[setting]);
  const updateSetting = useSettingsStore((s) => s.updateSetting);
  const [draft, setDraft] = useState(String(value));
  const invalid = draft.trim() === "" || !valid(Number(draft));
  return (
    <SettingsRow
      id={setting}
      title={title}
      htmlFor={id}
      description={
        invalid ? <span className="text-danger-400">{error}</span> : help
      }
    >
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          value={draft}
          aria-invalid={invalid}
          className="w-20 text-right tabular-nums"
          onChange={(e) => {
            setDraft(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value.trim() !== "" && valid(n))
              void updateSetting(setting, n);
          }}
        />
        <span className="text-xs text-dark-500">sec</span>
      </div>
    </SettingsRow>
  );
}

export default function SshPage() {
  const settings = useSettingsStore((s) => s.settings);
  const updateSetting = useSettingsStore((s) => s.updateSetting);
  const set = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) =>
    void updateSetting(key, value);
  // Local draft so a space typed mid-path survives the trimmed save.
  const [agentDraft, setAgentDraft] = useState(settings.sshAgentPath);

  return (
    <SettingsPage
      title="SSH"
      description="Defaults for every SSH connection on this device."
    >
      <SettingsGroup
        title="Connection"
        description="Hosts can override keepalive in their Advanced settings."
      >
        <SecondsRow
          id="ssh-keepalive"
          setting="sshKeepaliveSecs"
          title="Keepalive interval"
          help="How often to ping an idle server so the connection stays open. 0 turns it off."
          error="Use 0 (off) or 5–600 seconds"
          valid={keepaliveValid}
        />
        <SecondsRow
          id="ssh-connect-timeout"
          setting="sshConnectTimeoutSecs"
          title="Connect timeout"
          help="How long to wait for a server before giving up."
          error="Use 5–60 seconds"
          valid={connectTimeoutValid}
        />
        <SettingsRow
          id="sshTerminalType"
          title="Terminal type"
          htmlFor="ssh-term"
          description="The TERM value sent to the server."
        >
          <Select
            id="ssh-term"
            value={settings.sshTerminalType}
            options={TERM_OPTIONS}
            onValueChange={(v) => set("sshTerminalType", v as SshTerminalType)}
            className="w-44"
          />
        </SettingsRow>
        <SettingsRow
          id="sshAgentPath"
          title="SSH agent socket"
          htmlFor="ssh-agent-path"
          description="Leave empty to use the system agent (SSH_AUTH_SOCK, Windows OpenSSH agent or Pageant)."
        >
          <Input
            id="ssh-agent-path"
            value={agentDraft}
            placeholder="System agent"
            className="w-56 font-mono"
            onChange={(e) => {
              setAgentDraft(e.target.value);
              set("sshAgentPath", e.target.value.trim());
            }}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Host keys">
        <SettingsRow
          id="trustNewHosts"
          title="Trust new hosts automatically"
          htmlFor="trust-new-hosts"
          description="Skip the fingerprint check the first time you connect to a server. Changed keys still ask."
        >
          <Switch
            id="trust-new-hosts"
            checked={settings.trustNewHosts}
            onCheckedChange={(on) => set("trustNewHosts", on)}
          />
        </SettingsRow>
      </SettingsGroup>

      <KnownHostsGroup />
    </SettingsPage>
  );
}
