import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { MAX_TEAMS_PER_USER, USER_ROLES } from "../auth/roles.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { MAX_TEAM_DESCRIPTION, MAX_TEAM_NAME, type TeamService } from "../teams/service.js";

const name = z.string().trim().min(1).max(MAX_TEAM_NAME);
const description = z.string().trim().max(MAX_TEAM_DESCRIPTION).nullable().optional();

// D-170: off unless an admin turns it on.
const canMakePublic = z.boolean().optional().meta({
  description:
    "The team's publishers may make public the layers the team manages, and their own maps of such layers (D-170). Off by default.",
});

const CreateBody = z.strictObject({ name, description, canMakePublic });
const PatchBody = z.strictObject({ name: name.optional(), description, canMakePublic });

async function parse<T>(schema: z.ZodType<T>, c: { req: { json(): Promise<unknown> } }) {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

/** Teams (D-165), admin only, reads included. */
export function teamRoutes(teams: TeamService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/teams", adminOnly);
  routes.use("/teams/*", adminOnly);

  routes.get("/teams", async (c) => c.json({ teams: await teams.list() }));

  routes.post("/teams", async (c) => {
    const body = await parse(CreateBody, c);
    return c.json({ team: await teams.create(body) }, 201);
  });

  routes.get("/teams/:id", async (c) => c.json({ team: await teams.get(c.req.param("id")) }));

  routes.patch("/teams/:id", async (c) => {
    const body = await parse(PatchBody, c);
    return c.json({ team: await teams.update(c.req.param("id"), body) });
  });

  routes.delete("/teams/:id", async (c) => {
    const { members } = await teams.remove(c.req.param("id"));
    c.set("audit", { details: members.length > 0 ? { members } : undefined });
    return c.body(null, 204);
  });

  routes.get("/teams/:id/permissions", async (c) =>
    c.json({ permissions: await teams.permissions(c.req.param("id")) }),
  );

  /** A membership in the audit log: the team, and who joined or left it (D-145). */
  const memberNote = (
    action: "add_member" | "remove_member",
    id: string,
    { team, member, changed }: Awaited<ReturnType<TeamService["addMember"]>>,
  ) =>
    changed
      ? {
          action,
          entityType: "team",
          entityId: id,
          title: team,
          details: { member: { id: member.id, name: member.name, email: member.email } },
        }
      : (false as const);

  routes.put("/teams/:id/members/:userId", async (c) => {
    const id = c.req.param("id");
    const result = await teams.addMember(id, c.req.param("userId"), c.var.user.id);
    c.set("audit", memberNote("add_member", id, result));
    return c.json({ member: result.member });
  });

  routes.delete("/teams/:id/members/:userId", async (c) => {
    const id = c.req.param("id");
    const result = await teams.removeMember(id, c.req.param("userId"));
    c.set("audit", memberNote("remove_member", id, result));
    return c.body(null, 204);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const teamFields = {
  id: Uuid,
  name: z.string(),
  description: z.string().nullable(),
  memberCount: z.number().int().meta({ description: "People in the team, disabled ones too." }),
  layerCount: z.number().int().meta({ description: "Layers the team may read." }),
  mapCount: z.number().int().meta({ description: "Maps shared with the team." }),
  canMakePublic: z.boolean().meta({
    description: "Its publishers may make public the layers it manages (D-170).",
  }),
  personal: z.boolean().meta({
    description:
      "Made as one person's own team when they first signed in (D-195). Stays true when they are deleted.",
  }),
  personalUserId: Uuid.nullable().meta({
    description:
      "Whose own team it is: made together with the account at their first sign-in (D-195). Null for any other team.",
  }),
  createdAt: Timestamp,
};

/** A team as the API lists it (`TeamJson`). */
export const TeamSchema = named(
  "Team",
  "A team: a group of people that layer permissions, row rules and map shares are given to.",
  z.strictObject(teamFields),
);

/** Someone in a team (`TeamMemberJson`). */
const TeamMemberSchema = named(
  "TeamMember",
  "Someone in a team. Their role says what they may do, the team with which layers and maps.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    email: z.string(),
    role: z.enum(USER_ROLES),
    status: z.enum(["active", "disabled"]),
  }),
);

/** One team with its people and maps (`TeamDetailJson`). */
const TeamDetailSchema = named(
  "TeamDetail",
  "A team with its members and the maps shared with it.",
  z.strictObject({
    ...teamFields,
    members: z.array(TeamMemberSchema).meta({ description: "By name." }),
    maps: z
      .array(
        z.strictObject({
          id: Uuid,
          slug: z.string(),
          title: z.string(),
          grants: z.boolean().meta({
            description:
              "An admin shared it: the team reads whole the layers it had no permission on then, or when an admin added them.",
          }),
        }),
      )
      .meta({ description: "By title." }),
  }),
);

/** One layer a team reads (`PermissionJson`). */
const TeamPermissionSchema = z.strictObject({
  id: Uuid,
  teamId: Uuid,
  teamName: z.string(),
  layerId: Uuid,
  layerSlug: z.string(),
  layerTitle: z.string(),
  action: z.literal("read"),
  rowFilter: z.record(z.string(), z.unknown()).nullable().meta({
    description:
      "The row rule (`row_rule.schema.json` in the schemas package), or null for the whole layer.",
  }),
  export: z.boolean().meta({
    description: "The team may also export the layer, with the same row rule.",
  }),
  write: z.boolean().meta({
    description: "The team may also edit the layer's features, within the same row rule.",
  }),
  manage: z.boolean().meta({
    description: "The team's publishers manage the layer (D-169).",
  }),
  rowFilterText: z.string().nullable().meta({ description: "The row rule in plain words." }),
  ruleFits: z.boolean().meta({
    description:
      "False when the row rule no longer fits the layer's columns (D-132): the team is denied the layer until the rule is fixed or a refresh removes it.",
  }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

const teamNotFound: ErrorDoc = { status: 404, code: "team_not_found", when: "No such team." };
const userNotFound: ErrorDoc = { status: 404, code: "user_not_found", when: "No such user." };
const nameTaken: ErrorDoc = {
  status: 409,
  code: "team_name_taken",
  when: "Another team has this name, regardless of case.",
};

const TEAM_ID = { id: "The team's id." };

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const teamDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/teams",
    operationId: "listTeams",
    tag: "Teams",
    summary: "List teams",
    auth: "admin",
    stability: "stable",
    responses: {
      200: {
        description: "Every team, by name.",
        schema: z.strictObject({ teams: z.array(TeamSchema) }),
      },
    },
  },
  {
    method: "post",
    path: "/teams",
    operationId: "createTeam",
    tag: "Teams",
    summary: "Make a team",
    description:
      "A new team has no members, and reads no layers until it is given permissions on them.",
    auth: "admin",
    stability: "stable",
    body: CreateBody,
    bodyExamples: { "A team": { name: "Forestry", description: "Field staff and planners" } },
    responses: {
      201: { description: "The team.", schema: z.strictObject({ team: TeamSchema }) },
    },
    errors: [nameTaken],
  },
  {
    method: "get",
    path: "/teams/:id",
    operationId: "getTeam",
    tag: "Teams",
    summary: "Read a team",
    description: "The team with its members and the maps shared with it.",
    auth: "admin",
    stability: "stable",
    params: TEAM_ID,
    responses: {
      200: { description: "The team.", schema: z.strictObject({ team: TeamDetailSchema }) },
    },
    errors: [teamNotFound],
  },
  {
    method: "patch",
    path: "/teams/:id",
    operationId: "updateTeam",
    tag: "Teams",
    summary: "Change a team",
    description:
      "Changes the name, the description, or whether its publishers may make the layers it manages public (D-170). A `null` or empty description clears it.",
    auth: "admin",
    stability: "stable",
    params: TEAM_ID,
    body: PatchBody,
    responses: {
      200: { description: "The team.", schema: z.strictObject({ team: TeamSchema }) },
    },
    errors: [teamNotFound, nameTaken],
  },
  {
    method: "delete",
    path: "/teams/:id",
    operationId: "deleteTeam",
    tag: "Teams",
    summary: "Delete a team",
    description:
      "Also while it has members. Its layer permissions and map shares go with it; no person, layer or map does.",
    auth: "admin",
    stability: "stable",
    params: TEAM_ID,
    responses: { 204: { description: "Deleted." } },
    errors: [teamNotFound],
  },
  {
    method: "get",
    path: "/teams/:id/permissions",
    operationId: "listTeamPermissions",
    tag: "Teams",
    summary: "List a team's layer permissions",
    description:
      "The layers the team reads, with their row rules. Permissions are set per layer, on the layer's routes.",
    auth: "admin",
    stability: "stable",
    params: TEAM_ID,
    responses: {
      200: {
        description: "The permissions, by layer title.",
        schema: z.strictObject({ permissions: z.array(TeamPermissionSchema) }),
      },
    },
    errors: [teamNotFound],
  },
  {
    method: "put",
    path: "/teams/:id/members/:userId",
    operationId: "addTeamMember",
    tag: "Teams",
    summary: "Add someone to a team",
    description:
      "They then have what the team allows, on top of what their other teams do (D-166). Nothing changes when they are in it already. Applies at once to sessions, and to tile tokens when they are next renewed.",
    auth: "admin",
    stability: "stable",
    params: { ...TEAM_ID, userId: "The user's id." },
    responses: {
      200: {
        description: "The new member.",
        schema: z.strictObject({ member: TeamMemberSchema }),
      },
    },
    errors: [
      teamNotFound,
      userNotFound,
      {
        status: 422,
        code: "too_many_teams",
        when: `The person is in ${MAX_TEAMS_PER_USER} teams already.`,
      },
    ],
  },
  {
    method: "delete",
    path: "/teams/:id/members/:userId",
    operationId: "removeTeamMember",
    tag: "Teams",
    summary: "Take someone out of a team",
    description: "Nothing changes when they are not in it.",
    auth: "admin",
    stability: "stable",
    params: { ...TEAM_ID, userId: "The user's id." },
    responses: { 204: { description: "They are no longer in the team." } },
    errors: [teamNotFound, userNotFound],
  },
];
