/**
 * One team (/access/teams/:id, admins: D-165): its members, the layers it has a
 * permission on, and the maps shared with it. Members are added and removed
 * here; permissions are set on each layer, shares on each map.
 */
import { useState } from "react";
import { LuCheck, LuPencil, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import {
  accessMessage,
  MAX_TEAMS_PER_USER,
  TEAMS_KEY,
  teamKey,
  USERS_KEY,
  useTeam,
  useTeamPermissions,
  useUsers,
} from "../api/access.ts";
import { api } from "../api/client.ts";
import type { PermissionJson, TeamDetail, TeamMember } from "../api/types.ts";
import { SESSION_KEY } from "../auth/session.ts";
import { Card } from "../layers/shared.tsx";
import { RuleMisfitBadge } from "../permissions/PermissionsTab.tsx";
import { runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  MultiSelectField,
  PageHeader,
  Spinner,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { RoleBadge } from "./roles.tsx";
import { PersonalBadge } from "./TeamsPage.tsx";
import { DeleteTeamDialog, TeamFormDialog } from "./teamDialogs.tsx";

const HEAD = "text-xs text-neutral-500 uppercase";
const TITLE_LINK = "font-medium text-link hover:underline";

export function TeamPage({ id }: { id: string }) {
  const { mutate } = useSWRConfig();
  const [, navigate] = useLocation();
  const { data, error } = useTeam(id);
  const permissions = useTeamPermissions(id);
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  const team = data?.team;
  const close = () => setDialog(null);

  let content: React.ReactNode;
  if (error?.status === 404) {
    content = (
      <EmptyState
        title="Team not found"
        action={
          <Link href="/access/teams" className="text-sm text-link hover:underline">
            Back to teams
          </Link>
        }
      >
        It may have been deleted.
      </EmptyState>
    );
  } else if (team) {
    content = (
      <div className="space-y-6">
        <MembersCard team={team} />
        <LayersCard permissions={permissions.data?.permissions} error={permissions.error} />
        <MapsCard maps={team.maps} />
      </div>
    );
  } else if (error) {
    content = <Alert title="The team could not be loaded">{error.message}</Alert>;
  } else {
    content = (
      <div className="flex justify-center py-12">
        <Spinner label="Loading the team" />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title={team?.name ?? "Team"}
        breadcrumbs={[
          { label: "People", href: "/access/users" },
          { label: "Teams", href: "/access/teams" },
          { label: team?.name ?? "Team" },
        ]}
        badges={
          <>
            {team?.personal && <PersonalBadge />}
            {team?.canMakePublic && <Badge tone="green">Can make public</Badge>}
          </>
        }
        description={team?.description ?? undefined}
        actions={
          team && (
            <>
              <Button onClick={() => setDialog("edit")}>
                <LuPencil className="size-4" aria-hidden />
                Edit
              </Button>
              <Button onClick={() => setDialog("delete")}>
                <LuTrash2 className="size-4" aria-hidden />
                Delete
              </Button>
            </>
          )
        }
      />
      {content}
      {team && dialog === "edit" && (
        <TeamFormDialog
          team={team}
          onClose={close}
          onDone={async () => {
            close();
            await Promise.all([mutate(teamKey(id)), mutate(TEAMS_KEY)]);
            toast.success("Saved.");
          }}
        />
      )}
      {team && dialog === "delete" && (
        <DeleteTeamDialog
          team={team}
          onClose={close}
          onDone={async () => {
            toast.success(`“${team.name}” was deleted.`);
            navigate("/access/teams");
            await mutate(TEAMS_KEY);
          }}
        />
      )}
    </div>
  );
}

const PEOPLE = ["person", "people"] as const;

function MembersCard({ team }: { team: TeamDetail }) {
  const { mutate } = useSWRConfig();
  const users = useUsers();
  const [chosen, setChosen] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const memberIds = new Set(team.members.map((member) => member.id));
  const others = (users.data?.users ?? []).filter((user) => !memberIds.has(user.id));
  const memberUrl = (userId: string) => `${teamKey(team.id)}/members/${encodeURIComponent(userId)}`;
  // The session too: an admin may have changed their own teams.
  const reload = () =>
    Promise.all([teamKey(team.id), TEAMS_KEY, USERS_KEY, SESSION_KEY].map((key) => mutate(key)));

  async function add() {
    setAdding(true);
    try {
      await runBulk(
        others.filter((user) => chosen.includes(user.id)),
        (user) => api<unknown>(memberUrl(user.id), { method: "PUT" }),
        { past: "Added", verb: "add", noun: PEOPLE },
        reload,
        (failures) => accessMessage(failures[0]?.error),
      );
      setChosen([]);
    } finally {
      setAdding(false);
    }
  }

  async function remove(member: TeamMember) {
    setRemoving(member.id);
    try {
      await api<unknown>(memberUrl(member.id), { method: "DELETE" });
      await reload();
      toast.success(`${member.name} was removed from the team.`);
    } catch (caught) {
      toast.error(accessMessage(caught));
    } finally {
      setRemoving(null);
    }
  }

  return (
    <Card
      title="Members"
      description="Changes apply in the panel at once, and reach map tiles within about 5 minutes."
    >
      <form
        className="mb-4 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (chosen.length > 0 && !adding) void add();
        }}
      >
        <MultiSelectField
          label="Add people"
          className="min-w-64 flex-1"
          value={chosen}
          onValueChange={setChosen}
          placeholder="Search name or email"
          disabled={adding}
          options={others.map((user) => ({
            value: user.id,
            label: `${user.name} (${user.email})`,
            disabled: user.teams.length >= MAX_TEAMS_PER_USER,
          }))}
        />
        <Button type="submit" variant="primary" busy={adding} disabled={chosen.length === 0}>
          Add
        </Button>
      </form>
      {users.error && !users.data && (
        <div className="mb-4">
          <Alert title="The users could not be loaded">{users.error.message}</Alert>
        </div>
      )}
      {team.members.length === 0 ? (
        <p className="text-sm text-neutral-600">No members yet.</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Members</caption>
            <thead className={HEAD}>
              <tr>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Name
                </th>
                <th scope="col" className="hidden py-2 pr-3 font-medium sm:table-cell">
                  Email
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Role
                </th>
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {team.members.map((member) => (
                <tr key={member.id} aria-label={member.name}>
                  <td className="py-2 pr-3 font-medium text-neutral-900">
                    {member.name}
                    {member.status === "disabled" && (
                      <span className="ml-2">
                        <Badge tone="red">Disabled</Badge>
                      </span>
                    )}
                    <span className="block text-xs font-normal [overflow-wrap:anywhere] text-neutral-600 sm:hidden">
                      {member.email}
                    </span>
                  </td>
                  <td className="hidden py-2 pr-3 text-neutral-700 sm:table-cell">
                    {member.email}
                  </td>
                  <td className="py-2 pr-3">
                    <RoleBadge role={member.role} />
                  </td>
                  <td className="py-2 text-right">
                    <Button
                      variant="ghost"
                      aria-label={`Remove ${member.name}`}
                      busy={removing === member.id}
                      disabled={removing !== null}
                      onClick={() => void remove(member)}
                    >
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** A check mark where it is allowed, and nothing where not, so a column reads at a glance. */
function Allowed({ yes }: { yes: boolean }) {
  return yes ? (
    <LuCheck role="img" aria-label="Yes" className="size-4 text-green-700" />
  ) : (
    <span className="sr-only">No</span>
  );
}

function LayersCard({
  permissions,
  error,
}: {
  permissions: PermissionJson[] | undefined;
  error: Error | undefined;
}) {
  return (
    <Card title="Layers" description="Set on each layer's Permissions tab.">
      {!permissions ? (
        error ? (
          <Alert title="The permissions could not be loaded">{error.message}</Alert>
        ) : (
          <Spinner label="Loading the layers" />
        )
      ) : permissions.length === 0 ? (
        <p className="text-sm text-neutral-600">No layers yet.</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Layer permissions</caption>
            <thead className={HEAD}>
              <tr>
                {["Layer", "Reads", "Exports", "Edits", "Manages"].map((name) => (
                  <th key={name} scope="col" className="py-2 pr-3 font-medium">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {permissions.map((permission) => (
                <tr key={permission.id} aria-label={permission.layerTitle}>
                  <td className="py-2 pr-3">
                    <Link href={`/layers/${permission.layerId}/permissions`} className={TITLE_LINK}>
                      {permission.layerTitle}
                    </Link>
                  </td>
                  <td className="py-2 pr-3 text-neutral-700">
                    {permission.rowFilter ? (
                      <>
                        Rows where {permission.rowFilterText}
                        {permission.ruleFits === false && (
                          <>
                            {" "}
                            <RuleMisfitBadge />
                          </>
                        )}
                      </>
                    ) : (
                      "The whole layer"
                    )}
                  </td>
                  <td className="py-2 pr-3">
                    <Allowed yes={permission.export === true} />
                  </td>
                  <td className="py-2 pr-3">
                    <Allowed yes={permission.write === true} />
                  </td>
                  <td className="py-2 pr-3">
                    <Allowed yes={permission.manage === true} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function MapsCard({ maps }: { maps: TeamDetail["maps"] }) {
  return (
    <Card title="Shared maps" description="Set in each map's Share dialog.">
      {maps.length === 0 ? (
        <p className="text-sm text-neutral-600">No maps yet.</p>
      ) : (
        <ul aria-label="Shared maps" className="divide-y divide-neutral-100 text-sm">
          {maps.map((map) => (
            <li key={map.id} className="py-2">
              <Link href={`/maps/${map.id}`} className={TITLE_LINK}>
                {map.title}
              </Link>
              {map.grants && (
                <span className="ml-2 text-neutral-600">
                  Members read all its layers through the map.
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
