/**
 * People › Teams (/access/teams, admins: D-165): the teams with how many members,
 * layers and shared maps each has. Admins create, edit and delete them. A
 * team's page is TeamPage.tsx.
 */
import { useEffect, useState } from "react";
import { LuPencil, LuPlus, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation, useSearch } from "wouter";
import { TEAMS_KEY, useTeams } from "../api/access.ts";
import type { TeamJson } from "../api/types.ts";
import {
  Alert,
  Badge,
  Button,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { PeopleTabs } from "./PeopleTabs.tsx";
import { DeleteTeamDialog, TeamFormDialog } from "./teamDialogs.tsx";

type Action =
  { kind: "create" } | { kind: "edit"; team: TeamJson } | { kind: "delete"; team: TeamJson };

const number = (id: string, header: string, of: (team: TeamJson) => number) =>
  ({
    id,
    header,
    accessorFn: of,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "tabular-nums text-neutral-700" },
    cell: ({ row }) => of(row.original),
  }) satisfies TableColumn<TeamJson>;

/** A team made with someone's account (D-195). */
export function PersonalBadge() {
  return (
    <Tooltip label="Made for one person, with their account">
      <Badge>Personal</Badge>
    </Tooltip>
  );
}

export function TeamsPage() {
  const { mutate } = useSWRConfig();
  const { data, error } = useTeams();
  const [action, setAction] = useState<Action | null>(null);
  const close = () => setAction(null);
  const search = useSearch();
  const [location, navigate] = useLocation();

  // ?add=1 (from the command palette) opens New team once, then leaves the URL.
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("add") !== "1") return;
    params.delete("add");
    const rest = params.toString();
    navigate(rest ? `${location}?${rest}` : location, { replace: true });
    setAction({ kind: "create" });
  }, [search, location, navigate]);

  const table = useTableView({ sort: "name" });
  const columns: TableColumn<TeamJson>[] = [
    {
      id: "name",
      header: "Name",
      accessorFn: (team) => team.name.toLowerCase(),
      enableSorting: true,
      enableHiding: false,
      cell: ({ row: { original: team } }) => (
        <span className="flex flex-wrap items-center gap-2">
          <Link href={`/access/teams/${team.id}`} className="font-medium text-link hover:underline">
            {team.name}
          </Link>
          {team.personal && <PersonalBadge />}
        </span>
      ),
    },
    {
      id: "description",
      header: "Description",
      meta: { className: "text-neutral-700" },
      cell: ({ row }) => row.original.description,
    },
    number("members", "Members", (team) => team.memberCount),
    number("layers", "Layers", (team) => team.layerCount),
    number("maps", "Shared maps", (team) => team.mapCount),
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableHiding: false,
      meta: { className: "text-right whitespace-nowrap" },
      cell: ({ row: { original: team } }) => (
        <>
          <Tooltip label="Edit">
            <Button
              variant="ghost"
              aria-label={`Edit ${team.name}`}
              onClick={() => setAction({ kind: "edit", team })}
            >
              <LuPencil className="size-4" aria-hidden />
            </Button>
          </Tooltip>
          <Tooltip label="Delete">
            <Button
              variant="ghost"
              aria-label={`Delete ${team.name}`}
              onClick={() => setAction({ kind: "delete", team })}
            >
              <LuTrash2 className="size-4" aria-hidden />
            </Button>
          </Tooltip>
        </>
      ),
    },
  ];

  const newTeam = (
    <Button variant="primary" onClick={() => setAction({ kind: "create" })}>
      <LuPlus className="size-4" aria-hidden />
      New team
    </Button>
  );

  return (
    <div>
      <PageHeader
        title="People"
        description="A team decides which layers and maps its members work with. Someone in several teams gets what any of them allows."
        actions={newTeam}
      />
      <PeopleTabs current="teams" />
      {error && !data ? (
        <Alert title="The teams could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="teams"
          label="Teams"
          mode="client"
          table={table}
          columns={columns}
          rows={data?.teams}
          getRowId={(team) => team.id}
          rowLabel={(team) => team.name}
          searchPlaceholder="Search teams"
          searchText={(team) => `${team.name} ${team.description ?? ""}`}
          skeletonColumns={5}
          empty={
            <EmptyState title="No teams yet">
              Make a team, add people to it, then give it layers on each layer's Permissions tab.
            </EmptyState>
          }
        />
      )}
      {(action?.kind === "create" || action?.kind === "edit") && (
        <TeamFormDialog
          team={action.kind === "edit" ? action.team : null}
          onClose={close}
          onDone={async (team) => {
            close();
            await mutate(TEAMS_KEY);
            if (action.kind === "create") {
              toast.success(`“${team.name}” was created.`);
              navigate(`/access/teams/${team.id}`);
            } else toast.success("Saved.");
          }}
        />
      )}
      {action?.kind === "delete" && (
        <DeleteTeamDialog
          team={action.team}
          onClose={close}
          onDone={async () => {
            close();
            await mutate(TEAMS_KEY);
            toast.success(`“${action.team.name}” was deleted.`);
          }}
        />
      )}
    </div>
  );
}
