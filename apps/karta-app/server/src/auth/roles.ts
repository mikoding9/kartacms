/**
 * The four roles and what each may do (D-165). Every check asks for an
 * ability, never for a role's name. Which layers and maps it applies to comes
 * from the person's teams; `administer` needs none.
 */
export const USER_ROLES = ["admin", "publisher", "editor", "viewer"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export type Ability =
  /** Everything, everywhere. */
  | "administer"
  /** Edit features where a team has `write` (D-125). */
  | "edit_features"
  /** Upload into a team, and manage layers where a team has `manage` (D-168). */
  | "manage_layers";

const ABILITIES: Record<UserRole, readonly Ability[]> = {
  admin: ["administer", "manage_layers", "edit_features"],
  publisher: ["manage_layers", "edit_features"],
  editor: ["edit_features"],
  viewer: [],
};

export function abilitiesOf(role: UserRole): readonly Ability[] {
  return ABILITIES[role];
}

export function can(user: { role: UserRole }, ability: Ability): boolean {
  return ABILITIES[user.role].includes(ability);
}

/** The roles with an ability, for a query: the active admins, say. */
export function rolesWith(ability: Ability): UserRole[] {
  return USER_ROLES.filter((role) => can({ role }, ability));
}

/** Most teams one person can be in: their ids travel in the tile token (D-165). */
export const MAX_TEAMS_PER_USER = 20;
