import { useState } from "react";
import { Button } from "@/components/ui/Button";
import Textarea from "@/components/ui/Textarea";
import { TeamApiError } from "@/lib/api/teams";
import { type Team, useTeamStore } from "@/stores/teams/teamStore";

const entries = (text: string) => text.split(/[\s,]+/).filter(Boolean);

/** Owners and admins: the addresses allowed to see the team's vault data. */
export default function TeamAllowedIps({ team }: { team: Team }) {
  const setAllowedIps = useTeamStore((s) => s.setAllowedIps);
  const saved = (team.allowedIps ?? []).join("\n");
  // Drafts, pending saves and errors are kept per team, like the two-factor switch.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const text = drafts[team.id] ?? saved;
  const saving = savingIds.includes(team.id);
  const error = failures[team.id] ?? "";
  const changed = entries(text).join("\n") !== saved;

  const save = async () => {
    const teamId = team.id;
    setSavingIds((ids) => [...ids, teamId]);
    setFailures(({ [teamId]: _, ...rest }) => rest);
    const submitted = text;
    try {
      await setAllowedIps(teamId, entries(submitted));
      // Edits typed while saving stay for the next save.
      setDrafts(({ [teamId]: current, ...rest }) =>
        current === submitted || current === undefined
          ? rest
          : { ...rest, [teamId]: current },
      );
    } catch (err) {
      // The server names the problem (bad entry, or the caller's own address missing).
      const message =
        err instanceof TeamApiError &&
        (err.code === "IP_NOT_IN_LIST" || err.code === "VALIDATION_ERROR")
          ? `${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}.`
          : "Couldn't save the addresses. Check your connection and try again.";
      setFailures((all) => ({ ...all, [teamId]: message }));
    } finally {
      setSavingIds((ids) => ids.filter((id) => id !== teamId));
    }
  };

  return (
    <div className="mb-4 rounded-lg border border-dark-700 bg-dark-800 p-4">
      <label htmlFor="team-allowed-ips" className="font-medium text-white">
        Allowed IP addresses
      </label>
      <p id="team-allowed-ips-help" className="mt-1 text-sm text-dark-300">
        One address or range per line, like 203.0.113.5 or 10.0.0.0/8. Members
        connecting from anywhere else get no shared vault data. Leave empty to
        allow any address.
      </p>
      <Textarea
        id="team-allowed-ips"
        rows={3}
        value={text}
        onChange={(event) =>
          setDrafts((all) => ({ ...all, [team.id]: event.target.value }))
        }
        aria-describedby="team-allowed-ips-help"
        className="mt-3 font-mono"
        spellCheck={false}
      />
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger-400">
          {error}
        </p>
      )}
      <div className="mt-3 flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={saving || !changed}
          onClick={() => void save()}
        >
          Save addresses
        </Button>
      </div>
    </div>
  );
}
