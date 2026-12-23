/**
 * People › Roles (/access/roles, admins: D-083, D-141): roles with their user and
 * permission counts. Admins create roles (the admin flag is fixed then), rename
 * them, and delete a role no user has. /access/roles/:id lists a role's layer
 * permissions, each linking to the layer's Permissions tab.
 */

import type { ColumnDef } from "@tanstack/react-table";
import { useState } from "react";
import { LuPencil, LuPlus, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { accessMessage, ROLES_KEY, useRolePermissions, useRoles } from "../api/access.ts";
import { api } from "../api/client.ts";
import type { RoleJson } from "../api/types.ts";
import { Card } from "../layers/shared.tsx";
import { RuleMisfitBadge } from "../permissions/PermissionsTab.tsx";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  FormDialog,
  PageHeader,
  Spinner,
  TextField,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { PeopleTabs } from "./PeopleTabs.tsx";

const MAX_ROLE_NAME = 60;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

type Action =
  { kind: "create" } | { kind: "rename"; role: RoleJson } | { kind: "delete"; role: RoleJson };

export function RolesPage() {
  const { mutate } = useSWRConfig();
  const { data, error } = useRoles();
  const [action, setAction] = useState<Action | null>(null);
  const close = () => setAction(null);

  const table = useTableView({ sort: "name" });
  const columns: ColumnDef<RoleJson>[] = [
    {
      id: "name",
      header: "Name",
      accessorFn: (role) => role.name.toLowerCase(),
      enableSorting: true,
      enableHiding: false,
      cell: ({ row: { original: role } }) => (
        <span className="flex items-center gap-2">
          {role.isAdmin ? (
            <span className="font-medium text-neutral-900">{role.name}</span>
          ) : (
            <Link
              href={`/access/roles/${role.id}`}
              className="font-medium text-link hover:underline"
            >
              {role.name}
            </Link>
          )}
          {role.isAdmin && <Badge tone="blue">Admin</Badge>}
        </span>
      ),
    },
    {
      id: "users",
      header: "Users",
      accessorFn: (role) => role.userCount,
      enableSorting: true,
      sortDescFirst: true,
      meta: { className: "text-neutral-700" },
      cell: ({ row }) => count(row.original.userCount, "user"),
    },
    {
      id: "permissions",
      header: "Permissions",
      accessorFn: (role) => (role.isAdmin ? Number.MAX_SAFE_INTEGER : role.permissionCount),
      enableSorting: true,
      sortDescFirst: true,
      meta: { className: "text-neutral-700" },
      cell: ({ row: { original: role } }) =>
        role.isAdmin ? "Every layer" : count(role.permissionCount, "layer"),
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableHiding: false,
      meta: { className: "text-right whitespace-nowrap" },
      cell: ({ row: { original: role } }) => (
        <>
          <Tooltip label="Rename">
            <Button
              variant="ghost"
              aria-label={`Rename ${role.name}`}
              onClick={() => {
                setAction({ kind: "rename", role });
              }}
            >
              <LuPencil className="size-4" aria-hidden />
            </Button>
          </Tooltip>
          <Tooltip
            label={
              role.userCount > 0 ? "Users have this role. Give them another role first." : "Delete"
            }
          >
            <Button
              variant="ghost"
              aria-label={`Delete ${role.name}`}
              disabled={role.userCount > 0}
              focusableWhenDisabled
              className="data-disabled:cursor-not-allowed data-disabled:text-neutral-400"
              onClick={() => {
                setAction({ kind: "delete", role });
              }}
            >
              <LuTrash2 className="size-4" aria-hidden />
            </Button>
          </Tooltip>
        </>
      ),
    },
  ];

  const content =
    error && !data ? (
      <Alert title="The roles could not be loaded">{error.message}</Alert>
    ) : (
      <div className="space-y-3">
        <DataTable
          id="roles"
          label="Roles"
          mode="client"
          table={table}
          columns={columns}
          rows={data?.roles}
          getRowId={(role) => role.id}
          rowLabel={(role) => role.name}
          searchPlaceholder="Search roles"
          searchText={(role) => role.name}
          skeletonColumns={3}
          empty={<EmptyState title="No roles yet" />}
        />
        <p className="text-xs text-neutral-500">
          A role that users have cannot be deleted. Give them another role first.
        </p>
      </div>
    );

  return (
    <div>
      <PageHeader
        title="People"
        description="A role decides which layers its users read. Admin roles see and change everything."
        actions={
          <Button variant="primary" onClick={() => setAction({ kind: "create" })}>
            <LuPlus className="size-4" aria-hidden />
            New role
          </Button>
        }
      />
      <PeopleTabs current="roles" />
      {content}
      {(action?.kind === "create" || action?.kind === "rename") && (
        <RoleNameDialog
          role={action.kind === "rename" ? action.role : null}
          onClose={close}
          onDone={async (role) => {
            close();
            await mutate(ROLES_KEY);
            toast.success(
              action.kind === "create"
                ? `“${role.name}” was created.`
                : `Renamed to “${role.name}”.`,
            );
          }}
        />
      )}
      {action?.kind === "delete" && (
        <DeleteRoleDialog
          role={action.role}
          onClose={close}
          onDone={async () => {
            close();
            await mutate(ROLES_KEY);
            toast.success(`“${action.role.name}” was deleted.`);
          }}
        />
      )}
    </div>
  );
}

function RoleNameDialog({
  role,
  onClose,
  onDone,
}: {
  role: RoleJson | null;
  onClose: () => void;
  onDone: (role: RoleJson) => Promise<void>;
}) {
  const [name, setName] = useState(role?.name ?? "");
  const [isAdmin, setIsAdmin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const trimmed = name.trim();

  async function submit() {
    if (trimmed === "") {
      setError("Enter a name.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = role
        ? await api<{ role: RoleJson }>(`/api/roles/${encodeURIComponent(role.id)}`, {
            method: "PATCH",
            body: { name: trimmed },
          })
        : await api<{ role: RoleJson }>(ROLES_KEY, {
            method: "POST",
            body: { name: trimmed, isAdmin },
          });
      await onDone(result.role);
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={role ? `Rename “${role.name}”` : "New role"}
      submitLabel={role ? "Rename" : "Create role"}
      busy={busy}
      submitDisabled={trimmed === "" || trimmed.length > MAX_ROLE_NAME || trimmed === role?.name}
      onSubmit={() => void submit()}
    >
      <TextField
        label="Name"
        value={name}
        maxLength={MAX_ROLE_NAME}
        autoFocus
        error={error}
        onChange={(event) => setName(event.target.value)}
      />
      {!role && (
        <div className="space-y-2">
          <Checkbox label="Admin role" checked={isAdmin} onCheckedChange={setIsAdmin} />
          {isAdmin ? (
            <Alert tone="info">
              Users with an admin role see and change everything: layers, maps, users and roles.
              This cannot be changed later.
            </Alert>
          ) : (
            <p className="text-xs text-neutral-500">
              It cannot be changed later. Give the role layers on each layer's Permissions tab.
            </p>
          )}
        </div>
      )}
    </FormDialog>
  );
}

function DeleteRoleDialog({
  role,
  onClose,
  onDone,
}: {
  role: RoleJson;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await api<void>(`/api/roles/${encodeURIComponent(role.id)}`, { method: "DELETE" });
      await onDone();
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(false);
    }
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Delete “${role.name}”?`}
      confirmLabel="Delete role"
      tone="danger"
      busy={busy}
      onConfirm={() => void confirm()}
    >
      <p>
        {role.permissionCount > 0
          ? `Its ${count(role.permissionCount, "layer permission")} go with it.`
          : "It has no layer permissions."}
      </p>
      {error && (
        <div className="mt-3">
          <Alert>{error}</Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}

/** /access/roles/:id: the role's layer permissions. */
export function RolePage({ id }: { id: string }) {
  const roles = useRoles();
  const permissions = useRolePermissions(id);
  const role = roles.data?.roles.find((item) => item.id === id);

  let content: React.ReactNode;
  if (roles.isLoading || permissions.isLoading) {
    content = (
      <div className="flex justify-center py-12">
        <Spinner label="Loading the role" />
      </div>
    );
  } else if (roles.data && !role) {
    content = (
      <EmptyState
        title="Role not found"
        action={
          <Link href="/access/roles" className="text-sm text-link hover:underline">
            Back to roles
          </Link>
        }
      >
        It may have been deleted.
      </EmptyState>
    );
  } else if (!permissions.data) {
    content = (
      <Alert title="The permissions could not be loaded">
        {(permissions.error ?? roles.error)?.message ?? "No data received."}
      </Alert>
    );
  } else if (role?.isAdmin) {
    content = <Alert tone="info">An admin role reads every layer; it has no permissions.</Alert>;
  } else if (permissions.data.permissions.length === 0) {
    content = (
      <EmptyState title="No layers yet">
        Give this role layers on each layer's Permissions tab.
      </EmptyState>
    );
  } else {
    content = (
      <Card>
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Layer permissions</caption>
          <thead className="text-xs text-neutral-500 uppercase">
            <tr>
              <th scope="col" className="py-2 pr-3 font-medium">
                Layer
              </th>
              <th scope="col" className="py-2 font-medium">
                Reads
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {permissions.data.permissions.map((permission) => (
              <tr key={permission.id}>
                <td className="py-2 pr-3">
                  <Link
                    href={`/layers/${permission.layerId}/permissions`}
                    className="font-medium text-link hover:underline"
                  >
                    {permission.layerTitle}
                  </Link>
                </td>
                <td className="py-2 text-neutral-700">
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
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    );
  }

  return (
    <div>
      <PageHeader
        title={role?.name ?? "Role"}
        breadcrumbs={[
          { label: "People", href: "/access/users" },
          { label: "Roles", href: "/access/roles" },
          { label: role?.name ?? "Role" },
        ]}
        badges={role?.isAdmin ? <Badge tone="blue">Admin</Badge> : undefined}
        description={
          role ? `${count(role.userCount, "user")}. Layers it reads, and how.` : undefined
        }
      />
      {content}
    </div>
  );
}
