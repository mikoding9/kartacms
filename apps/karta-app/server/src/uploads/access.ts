/**
 * Who may do what with an upload (D-169). An upload belongs to a team, and is
 * for that team's publishers; without a team it is for admins only.
 *
 * Asked again inside the transaction of every change: the person's role and
 * teams are read from the database, and held. The order is the person, their
 * teams, then the upload, since deleting a person or a team updates the upload.
 */
import { asc, eq, inArray } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice, notThere } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";

/** Who acts. Changes trust only the id; lists also use what the session said. */
export type UploadUser = Pick<CurrentUser, "id" | "isAdmin" | "key">;

/** What a person may do with uploads now. */
export interface UploadRights {
  id: string;
  isAdmin: boolean;
  /** An active user whose role uploads. */
  publisher: boolean;
  teamIds: ReadonlySet<string>;
}

type OwnedUpload = Pick<typeof schema.uploads.$inferSelect, "id" | "uploadedBy" | "teamId">;

export const uploadNotFound = (id: string) => notThere("upload", id);
const notInTeam = () =>
  new ApiError(
    403,
    "not_in_team",
    "You aren't in that team. Choose another, or ask an admin to add you.",
  );
const abilityRequired = () =>
  new ApiError(403, "ability_required", "Your role doesn't allow uploading. Ask an admin.");

/** The person's role and teams, read now and held until the transaction ends. */
export async function uploadRights(
  tx: DbOrTx,
  user: Pick<UploadUser, "id">,
): Promise<UploadRights> {
  const [person] = await tx
    .select({ role: schema.users.role, status: schema.users.status })
    .from(schema.users)
    .where(eq(schema.users.id, user.id))
    .for("share");
  if (person?.status !== "active") {
    return { id: user.id, isAdmin: false, publisher: false, teamIds: new Set() };
  }
  const isAdmin = can(person, "administer");
  const teams = isAdmin
    ? []
    : await tx
        .select({ id: schema.teams.id })
        .from(schema.teams)
        .where(
          inArray(
            schema.teams.id,
            tx
              .select({ id: schema.teamMembers.teamId })
              .from(schema.teamMembers)
              .where(eq(schema.teamMembers.userId, user.id)),
          ),
        )
        .orderBy(asc(schema.teams.id))
        .for("key share");
  return {
    id: user.id,
    isAdmin,
    publisher: can(person, "manage_layers"),
    teamIds: new Set(teams.map((t) => t.id)),
  };
}

/**
 * Whether the person may give this team new layers: an admin any team or none,
 * a publisher one of their own.
 */
export async function assertUploadTeam(
  tx: DbOrTx,
  rights: UploadRights,
  teamId: string | null,
): Promise<void> {
  if (rights.isAdmin) {
    if (teamId === null) return;
    const [team] = await tx
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(eq(schema.teams.id, teamId))
      .for("key share");
    if (!team) throw notAChoice("team", teamId);
    return;
  }
  if (!rights.publisher) throw abilityRequired();
  if (teamId === null) {
    throw new ApiError(422, "team_required", "Choose the team that gets the new layers.");
  }
  // The database gives ids in lower case; a request may not.
  if (!rights.teamIds.has(teamId.toLowerCase())) throw notInTeam();
}

/**
 * - `read`, `delete`: the upload's team.
 * - `send`, its parts and its completion: whoever started it, while still in the team.
 * - `abort`: the team, and whoever started it even after leaving.
 *
 * 404 upload_not_found for an upload the person can't see.
 */
export function assertUpload(
  rights: UploadRights,
  upload: OwnedUpload,
  action: "read" | "delete" | "send" | "abort",
): void {
  if (rights.isAdmin) return;
  const mine = upload.uploadedBy === rights.id;
  const team = rights.publisher && upload.teamId !== null && rights.teamIds.has(upload.teamId);
  if (action === "abort" && mine) return;
  if (!team) {
    if (!mine || action === "read") throw uploadNotFound(upload.id);
    throw rights.publisher ? notInTeam() : abilityRequired();
  }
  if (action === "send" && !mine) {
    throw new ApiError(
      403,
      "not_your_upload",
      "Only the person who started this upload can finish it.",
    );
  }
}
