import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Alert } from "../ui/index.tsx";

/** Why someone in no team sees so little (D-165); nothing for admins, who need none. */
export function NoTeamNote() {
  const user = useCurrentUser();
  if (can(user, "administer") || user.teams.length > 0) return null;
  return (
    <div className="mb-4">
      <Alert tone="info">
        You're not in a team yet, so you see public layers only.
        {can(user, "manage_layers") && " Once an admin adds you to one, you can upload files."}
      </Alert>
    </div>
  );
}
