import { useState } from "react";
import Switch from "@/components/ui/Switch";
import { TeamApiError } from "@/lib/api/teams";
import { type Team, useTeamStore } from "@/stores/teams/teamStore";
import TeamAllowedIps from "./TeamAllowedIps";
import TeamGuardRails from "./TeamGuardRails";

/** The team's sign-in rule: a switch for owners and admins, a note for members. */
export default function TeamPolicy({
  team,
  canManage,
}: {
  team: Team;
  canManage: boolean;
}) {
  const setRequireTwoFactor = useTeamStore((s) => s.setRequireTwoFactor);
  // Kept per team: requests for several teams can be in flight while the user switches between them.
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const saving = savingIds.includes(team.id);
  const error = failures[team.id] ?? "";
  const on = team.requireTwoFactor ?? false;

  const change = async (next: boolean) => {
    const teamId = team.id;
    setSavingIds((ids) => [...ids, teamId]);
    setFailures(({ [teamId]: _, ...rest }) => rest);
    try {
      await setRequireTwoFactor(teamId, next);
    } catch (err) {
      const text =
        err instanceof TeamApiError && err.code === "TWO_FACTOR_NEEDED"
          ? "Turn on two-factor for your own account first."
          : "Couldn't change the rule. Check your connection and try again.";
      setFailures((all) => ({ ...all, [teamId]: text }));
    } finally {
      setSavingIds((ids) => ids.filter((id) => id !== teamId));
    }
  };

  return (
    <>
      {team.blocked === "two_factor_required" && (
        <p
          role="alert"
          className="mb-4 rounded border border-amber-300 p-3 text-sm text-amber-300"
        >
          This team requires two-factor sign-in. Turn on two-factor in Settings
          → Security to see its shared vaults.
        </p>
      )}
      {team.blocked === "ip_not_allowed" && (
        <p
          role="alert"
          className="mb-4 rounded border border-amber-300 p-3 text-sm text-amber-300"
        >
          This team only allows access from approved networks. Connect from one
          of them to see its shared vaults.
        </p>
      )}
      {canManage ? (
        <>
          <div className="mb-4 flex items-start justify-between gap-4 rounded-lg border border-dark-700 bg-dark-800 p-4">
            <div>
              <label
                htmlFor="team-require-two-factor"
                className="font-medium text-white"
              >
                Require two-factor sign-in
              </label>
              <p
                id="team-require-two-factor-help"
                className="mt-1 text-sm text-dark-300"
              >
                Members without two-factor get no shared vault data until they
                turn it on.
              </p>
              {error && (
                <p role="alert" className="mt-2 text-sm text-danger-400">
                  {error}
                </p>
              )}
            </div>
            <Switch
              id="team-require-two-factor"
              checked={on}
              disabled={saving}
              onCheckedChange={(next) => void change(next)}
              aria-describedby="team-require-two-factor-help"
            />
          </div>
          <TeamAllowedIps team={team} />
        </>
      ) : (
        on &&
        !team.blocked && (
          <p className="mb-4 text-sm text-dark-300">
            This team requires two-factor sign-in.
          </p>
        )
      )}
      <TeamGuardRails team={team} canManage={canManage} />
    </>
  );
}
