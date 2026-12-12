import { useState } from "react";
import { Button } from "@/components/ui/Button";
import Switch from "@/components/ui/Switch";
import Textarea from "@/components/ui/Textarea";
import { TeamApiError } from "@/lib/api/teams";
import {
  type GuardRails,
  type Team,
  useTeamStore,
} from "@/stores/teams/teamStore";

const NONE: GuardRails = {
  keysOnly: false,
  requireJumpHost: false,
  blockExport: false,
  restrictForwards: false,
  forwardAllowList: [],
};

const entries = (text: string) => text.split(/[\s,]+/).filter(Boolean);

type Flag = "keysOnly" | "requireJumpHost" | "blockExport" | "restrictForwards";

const SWITCHES: { key: Flag; id: string; label: string; help: string }[] = [
  {
    key: "keysOnly",
    id: "team-keys-only",
    label: "Keys only",
    help: "Team hosts accept key, certificate or agent sign-in; no passwords. Telnet is turned off.",
  },
  {
    key: "requireJumpHost",
    id: "team-require-jump-host",
    label: "Require a jump host",
    help: "Team hosts only connect through a jump host. Telnet is turned off.",
  },
  {
    key: "blockExport",
    id: "team-block-export",
    label: "Block host export",
    help: "Team hosts can't be exported to ssh_config or CSV.",
  },
  {
    key: "restrictForwards",
    id: "team-restrict-forwards",
    label: "Limit port forwards",
    help: "Port forwards over team hosts only reach the destinations listed below.",
  },
];

/**
 * Rules the app enforces on the team's hosts: switches and a destination list for owners and
 * admins, a summary for members. Enforced by each member's app, not by the server.
 */
export default function TeamGuardRails({
  team,
  canManage,
}: {
  team: Team;
  canManage: boolean;
}) {
  const setGuardRails = useTeamStore((s) => s.setGuardRails);
  const rails = { ...NONE, ...team.guardRails };
  const saved = rails.forwardAllowList.join("\n");
  // Kept per team, like the two-factor switch and the address list.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const text = drafts[team.id] ?? saved;
  const saving = savingIds.includes(team.id);
  const error = failures[team.id] ?? "";

  const run = async (patch: Partial<GuardRails>, fallback: string) => {
    const teamId = team.id;
    setSavingIds((ids) => [...ids, teamId]);
    setFailures(({ [teamId]: _, ...rest }) => rest);
    try {
      await setGuardRails(teamId, patch);
      return true;
    } catch (err) {
      const message =
        err instanceof TeamApiError && err.code === "VALIDATION_ERROR"
          ? `${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}.`
          : fallback;
      setFailures((all) => ({ ...all, [teamId]: message }));
      return false;
    } finally {
      setSavingIds((ids) => ids.filter((id) => id !== teamId));
    }
  };

  const saveList = async () => {
    const teamId = team.id;
    const submitted = text;
    const ok = await run(
      { forwardAllowList: entries(submitted) },
      "Couldn't save the destinations. Check your connection and try again.",
    );
    if (ok)
      // Edits typed while saving stay for the next save.
      setDrafts(({ [teamId]: current, ...rest }) =>
        current === submitted || current === undefined
          ? rest
          : { ...rest, [teamId]: current },
      );
  };

  if (!canManage) {
    const notes = [
      rails.keysOnly && "Sign in with a key; passwords aren't allowed.",
      rails.requireJumpHost && "Connect through a jump host.",
      rails.blockExport && "Hosts can't be exported.",
      rails.restrictForwards &&
        (rails.forwardAllowList.length
          ? `Port forwards can only reach ${rails.forwardAllowList.join(", ")}.`
          : "Port forwards are turned off."),
    ].filter(Boolean);
    if (!notes.length) return null;
    return (
      <div className="mb-4 text-sm text-dark-300">
        <p>This team's hosts have rules:</p>
        <ul className="mt-1 list-disc pl-5">
          {notes.map((note) => (
            <li key={note as string}>{note}</li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-lg border border-dark-700 bg-dark-800 p-4">
      <p className="font-medium text-white">Host rules</p>
      <p className="mt-1 text-sm text-dark-300">
        Each member's app enforces these on the team's hosts.
      </p>
      {SWITCHES.map(({ key, id, label, help }) => (
        <div key={key} className="mt-4 flex items-start justify-between gap-4">
          <div>
            <label htmlFor={id} className="text-white">
              {label}
            </label>
            <p id={`${id}-help`} className="mt-1 text-sm text-dark-300">
              {help}
            </p>
          </div>
          <Switch
            id={id}
            checked={rails[key]}
            disabled={saving}
            onCheckedChange={(next) =>
              void run(
                { [key]: next },
                "Couldn't change the rule. Check your connection and try again.",
              )
            }
            aria-describedby={`${id}-help`}
          />
        </div>
      ))}
      {rails.restrictForwards && (
        <>
          <label
            htmlFor="team-forward-allow-list"
            className="mt-4 block text-white"
          >
            Allowed forward destinations
          </label>
          <p
            id="team-forward-allow-list-help"
            className="mt-1 text-sm text-dark-300"
          >
            One host:port per line, like db.internal:5432 or 10.0.0.7:*. Use *
            for any host or port. Leave empty to allow no forwards.
          </p>
          <Textarea
            id="team-forward-allow-list"
            rows={3}
            value={text}
            onChange={(event) =>
              setDrafts((all) => ({ ...all, [team.id]: event.target.value }))
            }
            aria-describedby="team-forward-allow-list-help"
            className="mt-3 font-mono"
            spellCheck={false}
          />
          <div className="mt-3 flex justify-end">
            <Button
              type="button"
              size="sm"
              disabled={saving || entries(text).join("\n") === saved}
              onClick={() => void saveList()}
            >
              Save destinations
            </Button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger-400">
          {error}
        </p>
      )}
    </div>
  );
}
