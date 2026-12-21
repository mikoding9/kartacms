/**
 * SWR keys and hooks for users, roles and permissions (D-082, D-083), and the
 * messages for their error codes. All of these are admin-only on the server.
 */
import useSWR from "swr";
import { ApiError } from "./client.ts";
import type { LayerPermissions, PermissionJson, RoleJson, UserJson } from "./types.ts";

export const USERS_KEY = "/api/users";
export const ROLES_KEY = "/api/roles";
export const rolePermissionsKey = (roleId: string) =>
  `/api/roles/${encodeURIComponent(roleId)}/permissions`;
export const layerPermissionsKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/permissions`;

export function useUsers() {
  return useSWR<{ users: UserJson[] }, ApiError>(USERS_KEY);
}

export function useRoles(enabled = true) {
  return useSWR<{ roles: RoleJson[] }, ApiError>(enabled ? ROLES_KEY : null);
}

export function useRolePermissions(roleId: string) {
  return useSWR<{ permissions: PermissionJson[] }, ApiError>(rolePermissionsKey(roleId));
}

export function useLayerPermissions(layerId: string | null) {
  return useSWR<LayerPermissions, ApiError>(layerId ? layerPermissionsKey(layerId) : null);
}

/** Plain messages for the 409s and 400s of the access endpoints; the server's message otherwise. */
const MESSAGES: Record<string, string> = {
  cannot_change_self: "You cannot disable, delete or change the role of your own account.",
  last_admin: "This would leave no active admin. Make another user an admin first.",
  email_taken: "Another user has this email.",
  user_disabled: "The user is disabled. Enable them first.",
  invalid_role: "That role does not exist any more. Reload the page.",
  name_taken: "Another role has this name.",
  role_in_use: "Users still have this role. Give them another role first.",
  admin_role: "Admin roles read every layer; they need no permissions.",
  admin_required: "Only admins can do this.",
};

export function accessMessage(error: unknown): string {
  if (error instanceof ApiError) return MESSAGES[error.code] ?? error.message;
  return "Something went wrong. Try again.";
}
