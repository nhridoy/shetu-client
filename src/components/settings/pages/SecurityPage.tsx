import { useState } from "react";
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Select from "@/components/ui/Select";
import Switch from "@/components/ui/Switch";
import { useAuthStore } from "@/stores/auth/authStore";
import {
  LOCK_IDLE_MINUTES,
  useSettingsStore,
} from "@/stores/settings/settingsStore";
import { useTerminalStore } from "@/stores/terminal/terminalStore";
import DevicesSettings from "../security/DevicesSettings";
import RecentActivity from "../security/RecentActivity";
import TwoFactorSettings from "../security/TwoFactorSettings";

const IDLE_OPTIONS = LOCK_IDLE_MINUTES.map((m) => ({
  value: String(m),
  label: m === 0 ? "Off" : m === 1 ? "1 minute" : `${m} minutes`,
}));

/** Wide, self-contained content (two-factor setup, device list) inside a group. */
const Block = ({ id, children }: { id: string; children: React.ReactNode }) => (
  <div data-setting={id} className="px-4 py-4">
    {children}
  </div>
);

export default function SecurityPage() {
  const alwaysAsk = useAuthStore((s) => s.alwaysAsk);
  const setAlwaysAsk = useAuthStore((s) => s.setAlwaysAsk);
  const serverAuthenticated = useAuthStore((s) => s.serverAuthenticated);
  const minutes = useSettingsStore((s) => s.settings.lockAfterIdleMinutes);
  const onSystem = useSettingsStore((s) => s.settings.lockOnSystemLock);
  const sharePresence = useSettingsStore((s) => s.settings.sharePresence);
  const updateSetting = useSettingsStore((s) => s.updateSetting);
  const tabCount = useTerminalStore((s) => s.tabs.length);
  const closeAllTabs = useTerminalStore((s) => s.closeAllTabs);
  const [confirmClose, setConfirmClose] = useState(false);

  return (
    <SettingsPage
      title="Security"
      description="How Shetu protects your account and this device."
    >
      {serverAuthenticated && (
        <SettingsGroup title="Two-factor authentication">
          <Block id="two-factor">
            <TwoFactorSettings />
          </Block>
        </SettingsGroup>
      )}

      <SettingsGroup
        title="App lock"
        description="Applies to this device only."
      >
        <SettingsRow
          id="lockAfterIdleMinutes"
          title="Lock after idle"
          htmlFor="lock-idle"
          description="Lock Shetu when you haven't used it for a while."
        >
          <Select
            id="lock-idle"
            value={String(minutes)}
            options={IDLE_OPTIONS}
            onValueChange={(v) =>
              void updateSetting("lockAfterIdleMinutes", Number(v))
            }
            className="w-36"
          />
        </SettingsRow>
        <SettingsRow
          id="lockOnSystemLock"
          title="Lock on sleep or screen lock"
          htmlFor="lock-on-system"
          description="Locks Shetu when this computer sleeps or its screen locks. Open connections keep running; unlock with your password."
        >
          <Switch
            id="lock-on-system"
            checked={onSystem}
            onCheckedChange={(on) => void updateSetting("lockOnSystemLock", on)}
          />
        </SettingsRow>
        <SettingsRow
          id="alwaysAsk"
          title="Ask for password every time"
          htmlFor="always-ask-password"
          description="When off, Shetu securely remembers your password on this device and unlocks automatically when you open the app (entry expires after 14 days of inactivity or 90 days). When on, you'll enter your password on every launch and after logout, and any saved password is removed from this device."
        >
          <Switch
            id="always-ask-password"
            checked={alwaysAsk}
            onCheckedChange={setAlwaysAsk}
          />
        </SettingsRow>
      </SettingsGroup>

      {serverAuthenticated && (
        <>
          <SettingsGroup title="Devices">
            <Block id="devices">
              <DevicesSettings />
            </Block>
          </SettingsGroup>
          <SettingsGroup title="Recent activity">
            <Block id="recent-activity">
              <RecentActivity />
            </Block>
          </SettingsGroup>
          <SettingsGroup title="Teams">
            <SettingsRow
              id="sharePresence"
              title="Show my activity to teammates"
              htmlFor="share-presence"
              description="Teammates see when Shetu is open on this device and which shared hosts you're connected to. Personal hosts are never shown."
            >
              <Switch
                id="share-presence"
                checked={sharePresence}
                onCheckedChange={(on) =>
                  void updateSetting("sharePresence", on)
                }
              />
            </SettingsRow>
          </SettingsGroup>
        </>
      )}

      <SettingsGroup title="Sessions">
        <SettingsRow
          id="close-sessions"
          title="Close all sessions"
          description="Disconnects every open terminal tab on this device."
        >
          <Button
            type="button"
            variant="soft-destructive"
            size="sm"
            disabled={tabCount === 0}
            onClick={() => setConfirmClose(true)}
          >
            Close all ({tabCount})
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <ConfirmDialog
        open={confirmClose}
        title="Close all sessions?"
        message="Every open terminal tab disconnects."
        confirmLabel="Close all"
        destructive
        onConfirm={() => {
          setConfirmClose(false);
          closeAllTabs();
        }}
        onCancel={() => setConfirmClose(false)}
      />
    </SettingsPage>
  );
}
