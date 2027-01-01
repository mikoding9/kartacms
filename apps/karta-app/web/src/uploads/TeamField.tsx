/**
 * The team that new data belongs to (D-169): a publisher picks one of theirs, an
 * admin any or none. Shared by the upload and the layer that starts empty (D-179).
 */
import { type ReactNode, useState } from "react";
import { useSWRConfig } from "swr";
import { TEAMS_KEY, useTeams } from "../api/access.ts";
import { ApiError } from "../api/client.ts";
import type { TeamRef } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SESSION_KEY } from "../auth/session.ts";
import { SelectField } from "../layers/shared.tsx";
import { Alert, Button, Spinner } from "../ui/index.tsx";

/** The "no team" choice; a team's id is a uuid, so it can't clash. */
const NO_TEAM = "none";

/** The refusals about the chosen team, said beside its field. */
const TEAM_REFUSALS = new Map([
  ["team_required", "Choose a team."],
  ["not_in_team", "You aren't in that team any more. Choose another one."],
  ["team_not_found", "That team does not exist any more. Choose another one."],
]);

export interface TeamOptions {
  teams: TeamRef[];
  required: boolean;
}

/** Waits for the teams to choose from; an admin's come from the server. */
export function WithTeams({ children }: { children: (options: TeamOptions) => ReactNode }) {
  const user = useCurrentUser();
  const canAdminister = can(user, "administer");
  const all = useTeams(canAdminister);
  if (!canAdminister) return children({ teams: user.teams, required: true });
  if (all.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading teams" />
      </div>
    );
  }
  // Without the list the data would quietly go to no team.
  if (!all.data) {
    return (
      <Alert title="The teams could not be loaded">
        <p>You can go on once they are here, so that the layer goes to the team you mean.</p>
        <Button className="mt-2" onClick={() => void all.mutate()} busy={all.isValidating}>
          Retry
        </Button>
      </Alert>
    );
  }
  return children({ teams: all.data.teams, required: false });
}

export function useTeamChoice({ teams, required }: TeamOptions) {
  const { mutate } = useSWRConfig();
  const [value, setValue] = useState(() =>
    required ? (teams.length === 1 ? (teams[0]?.id ?? "") : "") : NO_TEAM,
  );
  const [error, setError] = useState<string | undefined>();
  // Also undefined when the user has left the team since they chose it.
  const team = teams.find((item) => item.id === value);
  return {
    team,
    /** Whether the choice will do; says so beside the field when not. */
    check: (): boolean => {
      const missing = required && !team;
      setError(missing ? "Choose a team." : undefined);
      return !missing;
    },
    /** Takes a refusal about the team, and loads the teams again. False for any other error. */
    refuse: (cause: unknown): boolean => {
      if (!(cause instanceof ApiError) || !TEAM_REFUSALS.has(cause.code)) return false;
      setError(TEAM_REFUSALS.get(cause.code));
      void mutate(SESSION_KEY);
      void mutate(TEAMS_KEY);
      return true;
    },
    field: { teams, required, value, error, onChange: setValue, onError: setError },
  };
}

export function TeamField({
  teams,
  required,
  value,
  error,
  onChange,
  onError,
  what,
  made = false,
}: ReturnType<typeof useTeamChoice>["field"] & {
  /** What the team gets, e.g. "the new layers". */
  what: "the new layer" | "the new layers";
  /** Made from other layers (D-253): nobody edits its features. */
  made?: boolean;
}) {
  if (!required && teams.length === 0) return null;
  const them = what === "the new layer" ? "it" : "them";
  return (
    <SelectField
      label="Team"
      className="max-w-sm"
      description={
        `The team ${made ? "reads and exports" : "reads, exports and edits"} ${what}, and its publishers manage ${them}.` +
        (required ? "" : " Without one, only admins do.")
      }
      value={value}
      placeholder="Choose a team"
      error={error}
      options={[
        ...(required ? [] : [{ value: NO_TEAM, label: "No team" }]),
        ...teams.map((team) => ({ value: team.id, label: team.name })),
      ]}
      onChange={(event) => {
        onChange(event.target.value);
        onError(undefined);
      }}
    />
  );
}
