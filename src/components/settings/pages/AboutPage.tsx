import { getVersion } from "@tauri-apps/api/app";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { useEffect, useRef, useState } from "react";
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import { isTauriAvailable } from "@/lib/common/utils";
import { exportLogs, reportProblem } from "@/lib/logging/logging";
import { applyBackup, buildBackup } from "@/lib/settings/backup";
import { saveFilePicker } from "@/lib/sftp/localFs";
import { useUpdateStore } from "@/stores/update/updateStore";

type Status = { ok: boolean; text: string } | null;

const StatusText = ({ status }: { status: Status }) =>
  status && (
    <span
      role={status.ok ? "status" : "alert"}
      className={status.ok ? "text-green-400" : "text-danger-400"}
    >
      {status.text}
    </span>
  );

const EXPORT_NAME = "shetu-settings.json";

// Browser builds only; the desktop app uses the native save dialog.
function downloadJson(name: string, json: string) {
  const blob = new Blob([json], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export default function AboutPage() {
  const [version, setVersion] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [logStatus, setLogStatus] = useState<Status>(null);
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const updateStatus = useUpdateStore((s) => s.status);
  const updateError = useUpdateStore((s) => s.error);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const openReleasePage = useUpdateStore((s) => s.openReleasePage);

  useEffect(() => {
    getVersion().then(setVersion, () => {});
  }, []);

  const exportSettings = async () => {
    const json = JSON.stringify(buildBackup(), null, 2);
    if (!isTauriAvailable()) return downloadJson(EXPORT_NAME, json);
    try {
      const path = await saveFilePicker(EXPORT_NAME);
      if (!path) return;
      await writeTextFile(path, json);
      setStatus({ ok: true, text: `Saved to ${path}` });
    } catch (err) {
      setStatus({
        ok: false,
        text: `Could not export settings: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const importFile = async (file: File) => {
    setImporting(true);
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(await file.text());
      } catch {
        throw new Error("Not a Shetu settings file");
      }
      const { applied, skipped } = await applyBackup(raw);
      setStatus({
        ok: true,
        text: `Imported ${plural(applied, "setting")}.${
          skipped ? ` Skipped ${skipped} that weren't valid.` : ""
        }`,
      });
    } catch (err) {
      setStatus({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setImporting(false);
    }
  };

  const busy = ["checking", "downloading", "installing"].includes(updateStatus);
  const updateText =
    updateStatus === "current"
      ? "You're up to date."
      : updateStatus === "development"
        ? "Updates are unavailable in development builds."
        : "Check GitHub Releases for a newer signed desktop version.";

  return (
    <SettingsPage
      title="About"
      description={version ? `Shetu ${version}` : "Shetu"}
    >
      <SettingsGroup title="Updates">
        <SettingsRow
          id="updates"
          title="App updates"
          description={
            updateStatus === "error" && updateError ? (
              <span role="alert" className="text-danger-400">
                Update check failed: {updateError}
              </span>
            ) : (
              updateText
            )
          }
        >
          {updateStatus === "error" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void openReleasePage()}
            >
              Open release page
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void checkForUpdates(true)}
          >
            {updateStatus === "checking"
              ? "Checking…"
              : ["available", "ready", "restart_required"].includes(
                    updateStatus,
                  )
                ? "Review update"
                : "Check for updates"}
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Backup"
        description={status && <StatusText status={status} />}
      >
        <SettingsRow
          id="export-settings"
          title="Export settings"
          description="Saves appearance, terminal, SSH defaults and keyboard shortcuts to a JSON file. Approvals and device paths stay on this device."
        >
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void exportSettings()}
          >
            Export…
          </Button>
        </SettingsRow>
        <SettingsRow
          id="import-settings"
          title="Import settings"
          description="Loads a file exported from Shetu. Anything invalid is skipped."
        >
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importFile(file);
            }}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={importing}
            onClick={() => fileRef.current?.click()}
          >
            Import…
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Troubleshooting"
        description={logStatus && <StatusText status={logStatus} />}
      >
        <SettingsRow
          id="export-logs"
          title="Export logs"
          description="Attach them to a bug report. Shetu never logs passwords, keys or terminal output, and removes IP addresses and hostnames from error messages."
        >
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              void exportLogs().then(
                (saved) =>
                  saved &&
                  setLogStatus({
                    ok: true,
                    text: "Logs exported. Attach the file to your bug report.",
                  }),
                (err) =>
                  setLogStatus({
                    ok: false,
                    text: `Could not export logs: ${err}`,
                  }),
              )
            }
          >
            Export logs
          </Button>
        </SettingsRow>
        <SettingsRow
          id="report-problem"
          title="Report a problem"
          description="Opens a new issue on GitHub."
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void reportProblem()}
          >
            Report…
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
