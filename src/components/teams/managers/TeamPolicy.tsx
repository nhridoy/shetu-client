import { useState } from "react";
import Switch from "@/components/ui/Switch";
import { TeamApiError } from "@/lib/api/teams";
import { type Team, useTeamStore } from "@/stores/teams/teamStore";

/** The team's sign-in rule: a switch for owners and admins, a note for members. */
export default function TeamPolicy({
  team,
  canManage,
}: {
  team: Team;
  canManage: boolean;
}) {
  const setRequireTwoFactor = useTeamStore((s) => s.setRequireTwoFactor);
  // Both remember their team, so switching teams mid-request shows neither on the other one.
  const [savingFor, setSavingFor] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ teamId: string; text: string }>();
  const saving = savingFor === team.id;
  const error = failure?.teamId === team.id ? failure.text : "";
  const on = team.requireTwoFactor ?? false;

  const change = async (next: boolean) => {
    const teamId = team.id;
    setSavingFor(teamId);
    setFailure(undefined);
    try {
      await setRequireTwoFactor(teamId, next);
    } catch (err) {
      setFailure({
        teamId,
        text:
          err instanceof TeamApiError && err.code === "TWO_FACTOR_NEEDED"
            ? "Turn on two-factor for your own account first."
            : "Couldn't change the rule. Check your connection and try again.",
      });
    } finally {
      setSavingFor((current) => (current === teamId ? null : current));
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
      {canManage ? (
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
      ) : (
        on &&
        !team.blocked && (
          <p className="mb-4 text-sm text-dark-300">
            This team requires two-factor sign-in.
          </p>
        )
      )}
    </>
  );
}
