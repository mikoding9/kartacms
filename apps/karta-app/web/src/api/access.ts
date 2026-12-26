/**
 * SWR keys and hooks for users, teams and permissions (D-082, D-083, D-165), and
 * the messages for their error codes. All of these are admin-only on the server.
 */
import useSWR from "swr";
import { ApiError, api } from "./client.ts";
import type {
  LayerPermissions,
  PermissionJson,
  TeamDetail,
  TeamJson,
  UserJson,
  UserRole,
} from "./types.ts";

export const USERS_KEY = "/api/users";
export const TEAMS_KEY = "/api/teams";
export const teamKey = (teamId: string) => `/api/teams/${encodeURIComponent(teamId)}`;
export const teamPermissionsKey = (teamId: string) => `${teamKey(teamId)}/permissions`;
export const layerPermissionsKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/permissions`;

export function useUsers() {
  return useSWR<{ users: UserJson[]; limit: number | null }, ApiError>(USERS_KEY);
}

export async function patchUser(
  id: string,
  body: {
    name?: string;
    role?: UserRole;
    teamIds?: string[];
    status?: UserJson["status"];
    /** Also turn off the webhooks they set up (D-224). */
    turnOffWebhooks?: true;
  },
): Promise<UserJson> {
  const result = await api<{ user: UserJson }>(`/api/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body,
  });
  return result.user;
}

export function useTeams(enabled = true) {
  return useSWR<{ teams: TeamJson[] }, ApiError>(enabled ? TEAMS_KEY : null);
}

export function useTeam(teamId: string) {
  return useSWR<{ team: TeamDetail }, ApiError>(teamKey(teamId));
}

export function useTeamPermissions(teamId: string) {
  return useSWR<{ permissions: PermissionJson[] }, ApiError>(teamPermissionsKey(teamId));
}

export function useLayerPermissions(layerId: string | null) {
  return useSWR<LayerPermissions, ApiError>(layerId ? layerPermissionsKey(layerId) : null);
}

/** Most teams one person can be in (D-165). */
export const MAX_TEAMS_PER_USER = 20;

/** Plain messages for the refusals of the access endpoints; the server's message otherwise. */
const MESSAGES: Record<string, string> = {
  cannot_change_self: "You cannot disable, delete or change the role of your own account.",
  last_admin: "This would leave no active admin. Make another user an admin first.",
  email_taken: "Another user has this email.",
  user_disabled: "The user is disabled. Enable them first.",
  team_not_found: "That team does not exist any more. Reload the page.",
  team_name_taken: "Another team has this name.",
  too_many_teams: `One person can be in at most ${MAX_TEAMS_PER_USER} teams.`,
  manage_needs_whole_read:
    "A team that manages the layer reads all of it. Remove its row rule first, or take “Can manage” away.",
  still_admin: "They are still an active admin, so nothing was changed. Reload the page.",
  admin_required: "Only admins can do this.",
  user_not_found: "That user does not exist any more. Reload the page.",
  data_changed: "Their data changed meanwhile. Look at it again, then delete.",
  deletion_ended: "The deletion was ended, because an admin enabled the user. What is left stays.",
  used_by_others: "Other people’s maps use these layers. Confirm that they may lose them.",
};

export function accessMessage(error: unknown): string {
  if (error instanceof ApiError) return MESSAGES[error.code] ?? error.message;
  return "Something went wrong. Try again.";
}
