/**
 * People › Users (/access/users, admins: D-082, D-141, D-165). Admins add users with
 * a name, email, role and teams. kartaCMS answers with an invite link, and emails
 * it when the server has email set up (D-120); otherwise the admin hands it over.
 * They change roles and teams, disable and enable users, make new invite or reset
 * links, and delete users. The server guards the last admin and the
 * admin's own account; its 409s are shown as they are.
 */

import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useState } from "react";
import { LuPlus } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { useLocation, useSearch } from "wouter";
import { formatDateTime } from "../activity/shared.tsx";
import {
  accessMessage,
  MAX_TEAMS_PER_USER,
  TEAMS_KEY,
  USERS_KEY,
  useTeams,
  useUsers,
} from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import { useEmailEnabled } from "../api/health.ts";
import type {
  CreatedLink,
  CreatedUser,
  InviteLink,
  MailDelivery,
  TeamJson,
  UserJson,
  UserRole,
} from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SESSION_KEY } from "../auth/session.ts";
import { APP_NAME } from "../brand/name.ts";
import { formatBytes } from "../fields/bytes.ts";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  CopyField,
  DataTable,
  EmptyState,
  FormDialog,
  MultiSelectField,
  PageHeader,
  type TableColumn,
  type TableFilter,
  TextField,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { PeopleTabs } from "./PeopleTabs.tsx";
import { lacksTeam, NO_TEAM_WARNING, ROLE_ORDER, ROLES, RoleBadge, RolePicker } from "./roles.tsx";

/** How soon a change of role or team, or a disabled user reaches map tiles (D-083, D-044). */
export const TOKEN_NOTE =
  "Changes to roles and teams apply in the panel at once, and reach map tiles within about 5 minutes.";

type Action =
  | { kind: "add" }
  | { kind: "access"; user: UserJson }
  | { kind: "disable"; user: UserJson }
  | { kind: "delete"; user: UserJson }
  | { kind: "link"; user: UserJson; link: InviteLink; delivery: MailDelivery };

/** The note at the top of the page, from GET /api/health (D-120). */
export const EMAIL_ON_NOTE = "Invite and reset links are emailed.";
export const EMAIL_OFF_NOTE = "Email is off: copy each link and send it yourself.";

export function UsersPage() {
  const me = useCurrentUser();
  const { mutate } = useSWRConfig();
  const users = useUsers();
  const table = useTableView({ sort: "name", filters: ["role", "team", "status"] });
  const emailEnabled = useEmailEnabled();
  const teams = useTeams();
  const [action, setAction] = useState<Action | null>(null);
  const search = useSearch();
  const [location, navigate] = useLocation();

  // ?add=1 (from the command palette, D-145) opens Add user once, then leaves the URL.
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("add") !== "1") return;
    params.delete("add");
    const rest = params.toString();
    navigate(rest ? `${location}?${rest}` : location, { replace: true });
    setAction({ kind: "add" });
  }, [search, location, navigate]);
  const [busyId, setBusyId] = useState<string | null>(null);

  // The session too: an admin may have changed their own teams.
  const reload = () => Promise.all([USERS_KEY, TEAMS_KEY, SESSION_KEY].map((key) => mutate(key)));

  /** A change without a dialog of its own (enable, new link); its result is a toast. */
  async function run(user: UserJson, work: () => Promise<void>) {
    setBusyId(user.id);
    try {
      await work();
    } catch (caught) {
      toast.error(accessMessage(caught));
    } finally {
      setBusyId(null);
    }
  }

  const newLink = (user: UserJson) =>
    run(user, async () => {
      const result = await api<CreatedLink>(`/api/users/${encodeURIComponent(user.id)}/link`, {
        method: "POST",
      });
      await reload();
      setAction({ kind: "link", user, link: result.link, delivery: result.delivery ?? null });
    });

  const enable = (user: UserJson) =>
    run(user, async () => {
      await patchUser(user.id, { status: "active" });
      await reload();
      toast.success(`${user.name} was enabled.`);
    });

  /** The same for everyone; admins have none (D-196). */
  const storageLimit = users.data?.limit ?? null;
  const columns: TableColumn<UserJson>[] = [
    {
      id: "name",
      header: "Name",
      accessorFn: (user) => user.name.toLowerCase(),
      enableSorting: true,
      enableHiding: false,
      meta: { className: "font-medium text-neutral-900" },
      cell: ({ row: { original: user } }) => (
        <>
          {user.name}
          {user.id === me.id && (
            <span className="ml-2">
              <Badge>You</Badge>
            </span>
          )}
        </>
      ),
    },
    {
      id: "email",
      header: "Email",
      accessorFn: (user) => user.email.toLowerCase(),
      enableSorting: true,
      meta: { className: "text-neutral-700" },
      cell: ({ row }) => row.original.email,
    },
    {
      id: "role",
      header: "Role",
      accessorFn: (user) => ROLE_ORDER.indexOf(user.role),
      enableSorting: true,
      cell: ({ row }) => <RoleBadge role={row.original.role} />,
    },
    {
      id: "teams",
      header: "Teams",
      meta: { className: "text-neutral-700" },
      cell: ({ row: { original: user } }) =>
        user.teams.length > 0 ? (
          user.teams.map((team) => team.name).join(", ")
        ) : lacksTeam(user.role, []) ? (
          <span className="text-neutral-500">No team</span>
        ) : null,
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (user) => user.status,
      enableSorting: true,
      cell: ({ row: { original: user } }) => (
        <span className="flex flex-wrap gap-1">
          {user.status === "active" ? (
            <Badge tone="green">Active</Badge>
          ) : (
            <Badge tone="red">Disabled</Badge>
          )}
          {user.invitePending ? (
            <Badge tone="amber">Invite pending</Badge>
          ) : (
            !user.hasPassword && <Badge tone="amber">No password yet</Badge>
          )}
        </span>
      ),
    },
    {
      id: "storage",
      header: "Storage",
      accessorFn: (user) => user.storageUsed,
      enableSorting: true,
      meta: { className: "whitespace-nowrap text-neutral-700" },
      cell: ({ row: { original: user } }) =>
        storageLimit !== null && user.role !== "admin"
          ? `${formatBytes(user.storageUsed)} of ${formatBytes(storageLimit)}`
          : formatBytes(user.storageUsed),
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableHiding: false,
      meta: { className: "text-right whitespace-nowrap" },
      cell: ({ row: { original: user } }) => (
        <span className="inline-flex flex-wrap justify-end gap-1">
          <Button
            variant="ghost"
            aria-label={`Change role and teams of ${user.name}`}
            onClick={() => {
              setAction({ kind: "access", user });
            }}
          >
            Role and teams
          </Button>
          {user.status === "active" ? (
            <>
              <Button
                variant="ghost"
                busy={busyId === user.id}
                aria-label={
                  user.hasPassword
                    ? `New reset link for ${user.name}`
                    : `New invite link for ${user.name}`
                }
                onClick={() => void newLink(user)}
              >
                {user.hasPassword ? "Reset link" : "Invite link"}
              </Button>
              <Button
                variant="ghost"
                aria-label={`Disable ${user.name}`}
                onClick={() => {
                  setAction({ kind: "disable", user });
                }}
              >
                Disable
              </Button>
            </>
          ) : (
            <Button
              variant="ghost"
              busy={busyId === user.id}
              aria-label={`Enable ${user.name}`}
              onClick={() => void enable(user)}
            >
              Enable
            </Button>
          )}
          <Button
            variant="ghost"
            aria-label={`Delete ${user.name}`}
            onClick={() => {
              setAction({ kind: "delete", user });
            }}
          >
            Delete
          </Button>
        </span>
      ),
    },
  ];

  const filters: TableFilter<UserJson>[] = [
    {
      id: "role",
      label: "Role",
      options: ROLE_ORDER.map((role) => ({ value: role, label: ROLES[role].label })),
      value: (user) => user.role,
    },
    {
      id: "team",
      label: "Team",
      options: teamOptions(teams.data?.teams ?? []),
      value: (user) => user.teams.map((team) => team.id),
    },
    {
      id: "status",
      label: "Status",
      options: [
        { value: "active", label: "Active" },
        { value: "disabled", label: "Disabled" },
      ],
      value: (user) => user.status,
    },
  ];

  const content =
    users.error && !users.data ? (
      <Alert title="The users could not be loaded">{users.error.message}</Alert>
    ) : (
      <DataTable
        id="users"
        label="Users"
        mode="client"
        table={table}
        columns={columns}
        rows={users.data?.users}
        getRowId={(user) => user.id}
        rowLabel={(user) => user.name}
        filters={filters}
        selectable
        // You cannot disable yourself, so you are not offered.
        canSelect={(user) => user.id !== me?.id}
        bulkActions={(selected, clear) => (
          <UsersBulkActions selected={selected} clear={clear} reload={reload} />
        )}
        searchPlaceholder="Search name or email"
        searchText={(user) => `${user.name} ${user.email}`}
        skeletonColumns={6}
        empty={<EmptyState title="No users yet" />}
      />
    );

  const close = () => setAction(null);

  return (
    <div>
      <PageHeader
        title="People"
        description={`People who can sign in. ${TOKEN_NOTE}`}
        actions={
          <Button
            variant="primary"
            onClick={() => {
              setAction({ kind: "add" });
            }}
          >
            <LuPlus className="size-4" aria-hidden />
            Add user
          </Button>
        }
      />
      <PeopleTabs current="users" />
      {emailEnabled !== undefined && (
        <p className="mb-4 text-sm text-neutral-600">
          {emailEnabled ? EMAIL_ON_NOTE : EMAIL_OFF_NOTE}
        </p>
      )}
      {content}
      {action?.kind === "add" && (
        <AddUserDialog
          teams={teams.data?.teams ?? []}
          emailEnabled={emailEnabled === true}
          onClose={close}
          onCreated={async ({ user, link, delivery }) => {
            await reload();
            setAction({ kind: "link", user, link, delivery: delivery ?? null });
          }}
        />
      )}
      {action?.kind === "access" && (
        <AccessDialog
          user={action.user}
          teams={teams.data?.teams ?? []}
          onClose={close}
          onDone={async (user) => {
            close();
            await reload();
            toast.success(`Saved the role and teams of ${user.name}.`);
          }}
        />
      )}
      {action?.kind === "disable" && (
        <DisableDialog
          user={action.user}
          onClose={close}
          onDone={async () => {
            close();
            await reload();
            toast.success(`${action.user.name} was disabled.`);
          }}
        />
      )}
      {action?.kind === "delete" && (
        <DeleteDialog
          user={action.user}
          onClose={close}
          onDone={async (text) => {
            close();
            await reload();
            toast.success(text);
          }}
        />
      )}
      {action?.kind === "link" && (
        <LinkDialog
          user={action.user}
          link={action.link}
          delivery={action.delivery}
          onClose={close}
        />
      )}
    </div>
  );
}

const USER_NOUN = ["user", "users"] as const;

/**
 * The users bulk bar (D-145): disable the active ones, enable the disabled ones,
 * one PATCH each. Deleting stays one at a time, where the dialog can offer to
 * disable instead.
 */
function UsersBulkActions({
  selected,
  clear,
  reload,
}: {
  selected: UserJson[];
  clear: () => void;
  reload: () => Promise<unknown>;
}) {
  const active = selected.filter((user) => user.status === "active");
  const disabled = selected.filter((user) => user.status === "disabled");
  const count = (n: number) => (n === 1 ? "1 user" : `${n} users`);
  return (
    <>
      <BulkAction
        label="Disable"
        tone="danger"
        disabled={active.length === 0}
        confirm={{
          title: `Disable ${count(active.length)}?`,
          body: "They are signed out at once and cannot sign in. Their personal keys stop reading within about 5 minutes. You can enable them again later.",
          confirmLabel: "Disable",
        }}
        run={() =>
          runBulk(
            active,
            (user) => patchUser(user.id, { status: "disabled" }),
            { past: "Disabled", verb: "disable", noun: USER_NOUN },
            reload,
          )
        }
        onDone={clear}
      />
      <BulkAction
        label="Enable"
        disabled={disabled.length === 0}
        run={() =>
          runBulk(
            disabled,
            (user) => patchUser(user.id, { status: "active" }),
            { past: "Enabled", verb: "enable", noun: USER_NOUN },
            reload,
          )
        }
        onDone={clear}
      />
    </>
  );
}

async function patchUser(
  id: string,
  body: { name?: string; role?: UserRole; teamIds?: string[]; status?: UserJson["status"] },
): Promise<UserJson> {
  const result = await api<{ user: UserJson }>(`/api/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body,
  });
  return result.user;
}

const teamOptions = (teams: TeamJson[]) =>
  teams.map((team) => ({ value: team.id, label: team.name }));

/** The role and teams of a person, with the note that a missing team matters (D-165). */
function AccessFields({
  role,
  teamIds,
  teams,
  onRole,
  onTeams,
}: {
  role: UserRole;
  teamIds: string[];
  teams: TeamJson[];
  onRole: (role: UserRole) => void;
  onTeams: (teamIds: string[]) => void;
}) {
  return (
    <>
      <RolePicker value={role} onChange={onRole} />
      <MultiSelectField
        label="Teams"
        value={teamIds}
        onValueChange={onTeams}
        options={teamOptions(teams)}
        max={MAX_TEAMS_PER_USER}
        placeholder={teams.length === 0 ? "No teams yet" : "Search teams"}
        description={`They get what any of their teams allows. At most ${MAX_TEAMS_PER_USER}.`}
      />
      {lacksTeam(role, teamIds) && <Alert tone="info">{NO_TEAM_WARNING}</Alert>}
    </>
  );
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

function AddUserDialog({
  teams,
  emailEnabled,
  onClose,
  onCreated,
}: {
  teams: TeamJson[];
  emailEnabled: boolean;
  onClose: () => void;
  onCreated: (created: CreatedUser) => Promise<void>;
}) {
  const [form, setForm] = useState({
    name: "",
    email: "",
    role: "viewer" as UserRole,
    teamIds: [] as string[],
  });
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const name = form.name.trim();
    const email = form.email.trim().toLowerCase();
    const problems: typeof errors = {};
    if (!name) problems.name = "Enter a name.";
    if (!EMAIL.test(email)) problems.email = "Enter an email address.";
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<CreatedUser>(USERS_KEY, {
        method: "POST",
        body: { name, email, role: form.role, teamIds: form.teamIds },
      });
      await onCreated(result);
    } catch (caught) {
      setBusy(false);
      if (caught instanceof ApiError && caught.code === "email_taken") {
        setErrors({ email: accessMessage(caught) });
      } else {
        setError(accessMessage(caught));
      }
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title="Add user"
      description={
        emailEnabled
          ? `${APP_NAME} emails them an invite link and shows it to you too. The user sets their own password on it.`
          : `${APP_NAME} answers with an invite link for you to send. The user sets their own password on it.`
      }
      submitLabel="Add user"
      busy={busy}
      onSubmit={() => void submit()}
    >
      <TextField
        label="Name"
        value={form.name}
        maxLength={100}
        autoFocus
        error={errors.name}
        onChange={(event) => setForm({ ...form, name: event.target.value })}
      />
      <TextField
        label="Email"
        type="email"
        value={form.email}
        error={errors.email}
        onChange={(event) => setForm({ ...form, email: event.target.value })}
      />
      <AccessFields
        role={form.role}
        teamIds={form.teamIds}
        teams={teams}
        onRole={(role) => setForm({ ...form, role })}
        onTeams={(teamIds) => setForm({ ...form, teamIds })}
      />
      {error && <Alert>{error}</Alert>}
    </FormDialog>
  );
}

function AccessDialog({
  user,
  teams,
  onClose,
  onDone,
}: {
  user: UserJson;
  teams: TeamJson[];
  onClose: () => void;
  onDone: (user: UserJson) => Promise<void>;
}) {
  const before = user.teams.map((team) => team.id);
  const [role, setRole] = useState(user.role);
  const [teamIds, setTeamIds] = useState(before);
  const roleChanged = role !== user.role;
  const teamsChanged =
    teamIds.length !== before.length || teamIds.some((id) => !before.includes(id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await onDone(
        await patchUser(user.id, {
          ...(roleChanged ? { role } : {}),
          ...(teamsChanged ? { teamIds } : {}),
        }),
      );
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Role and teams of ${user.name}`}
      description={TOKEN_NOTE}
      submitLabel="Save"
      busy={busy}
      submitDisabled={!roleChanged && !teamsChanged}
      onSubmit={() => void submit()}
    >
      <AccessFields
        role={role}
        teamIds={teamIds}
        teams={teams}
        onRole={setRole}
        onTeams={setTeamIds}
      />
      {error && <Alert>{error}</Alert>}
    </FormDialog>
  );
}

function DisableDialog({
  user,
  onClose,
  onDone,
}: {
  user: UserJson;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await patchUser(user.id, { status: "disabled" });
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
      title={`Disable ${user.name}?`}
      confirmLabel="Disable"
      tone="danger"
      busy={busy}
      onConfirm={() => void confirm()}
    >
      <p>
        They are signed out at once and cannot sign in. Their personal keys stop reading within
        about 5 minutes. You can enable them again later.
      </p>
      {error && (
        <div className="mt-3">
          <Alert>{error}</Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}

function DeleteDialog({
  user,
  onClose,
  onDone,
}: {
  user: UserJson;
  onClose: () => void;
  onDone: (notice: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<"delete" | "disable" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(kind: "delete" | "disable") {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "delete") {
        await api<void>(`/api/users/${encodeURIComponent(user.id)}`, { method: "DELETE" });
        await onDone(`${user.name} was deleted.`);
      } else {
        await patchUser(user.id, { status: "disabled" });
        await onDone(`${user.name} was disabled.`);
      }
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(null);
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            Delete {user.name}?
          </Dialog.Title>
          <Dialog.Description render={<div />} className="mt-2 space-y-2 text-sm text-neutral-600">
            <p>
              Their maps stay, without an owner, for admins to edit. Their personal keys stop
              reading. This cannot be undone.
            </p>
            <p>Disabling keeps the account, so it can be enabled again.</p>
          </Dialog.Description>
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button variant="secondary" />} disabled={busy !== null}>
              Cancel
            </Dialog.Close>
            {user.status === "active" && (
              <Button
                busy={busy === "disable"}
                disabled={busy !== null}
                onClick={() => void act("disable")}
              >
                Disable instead
              </Button>
            )}
            <Button
              variant="danger"
              busy={busy === "delete"}
              disabled={busy !== null}
              onClick={() => void act("delete")}
            >
              Delete user
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** "Sending the email failed: <error>." without a doubled full stop. */
export function deliveryFailedMessage(error: string): string {
  const reason = error.trim().replace(/[.\s]+$/, "");
  return `Sending the email failed: ${reason || "unknown error"}. Copy the link and send it yourself.`;
}

function LinkDialog({
  user,
  link,
  delivery,
  onClose,
}: {
  user: UserJson;
  link: InviteLink;
  delivery: MailDelivery;
  onClose: () => void;
}) {
  const invite = link.kind === "invite";
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            {invite ? `Invite link for ${user.name}` : `Password reset link for ${user.name}`}
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            {delivery === null
              ? `${APP_NAME} doesn't send email: copy the link and send it to them.`
              : delivery.status === "sent"
                ? `Emailed to ${delivery.to}.`
                : `The email to ${delivery.to} was not sent.`}
          </Dialog.Description>
          <div className="mt-4 space-y-3">
            {delivery?.status === "failed" && (
              <Alert>{deliveryFailedMessage(delivery.error)}</Alert>
            )}
            <CopyField
              label={invite ? "Invite link" : "Reset link"}
              value={link.url}
              description={`Works once, until ${formatDateTime(link.expiresAt)}. ${
                invite
                  ? "They set their password on it."
                  : "They choose a new password on it, and are signed out everywhere."
              }`}
            />
          </div>
          <div className="mt-5 flex justify-end">
            <Dialog.Close render={<Button variant="primary" />}>Done</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
