/**
 * People › Users (/access/users, admins: D-082, D-141). Admins add users with a name,
 * email and role. kartaCMS answers with an invite link, and emails it when the
 * server has email set up (D-120); otherwise the admin hands it over. They change roles, disable and enable users, make new invite or
 * reset links, and delete users. The server guards the last admin and the
 * admin's own account; its 409s are shown as they are.
 */

import { Dialog } from "@base-ui/react/dialog";
import { useState } from "react";
import { LuPlus } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { formatDateTime } from "../activity/shared.tsx";
import { accessMessage, ROLES_KEY, USERS_KEY, useRoles, useUsers } from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import { useEmailEnabled } from "../api/health.ts";
import type {
  CreatedLink,
  CreatedUser,
  InviteLink,
  MailDelivery,
  RoleJson,
  UserJson,
} from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { Card, SelectField } from "../layers/shared.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  CopyField,
  EmptyState,
  FormDialog,
  PageHeader,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { PeopleTabs } from "./PeopleTabs.tsx";

/** How soon a role change or a disabled user reaches map tiles (D-083, D-044). */
export const TOKEN_NOTE =
  "Role changes apply in the panel at once, and reach map tiles within about 5 minutes.";

type Action =
  | { kind: "add" }
  | { kind: "role"; user: UserJson }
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
  const emailEnabled = useEmailEnabled();
  const roles = useRoles();
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = () => Promise.all([mutate(USERS_KEY), mutate(ROLES_KEY)]);

  /** A change without a dialog of its own (enable, new link); errors go above the table. */
  async function run(user: UserJson, work: () => Promise<void>) {
    setBusyId(user.id);
    setNotice(null);
    try {
      await work();
    } catch (caught) {
      setNotice({ tone: "error", text: accessMessage(caught) });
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
      setNotice({ tone: "success", text: `${user.name} was enabled.` });
    });

  let content: React.ReactNode;
  if (users.isLoading) {
    content = (
      <div className="flex justify-center py-12">
        <Spinner label="Loading users" />
      </div>
    );
  } else if (users.error || !users.data) {
    content = (
      <Alert title="The users could not be loaded">
        {users.error?.message ?? "No data received."}
      </Alert>
    );
  } else if (users.data.users.length === 0) {
    content = <EmptyState title="No users yet" />;
  } else {
    content = (
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Users</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                {["Name", "Email", "Role", "Status"].map((heading) => (
                  <th key={heading} scope="col" className="py-2 pr-3 font-medium">
                    {heading}
                  </th>
                ))}
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {users.data.users.map((user) => (
                <tr key={user.id} aria-label={user.name} className="align-middle">
                  <td className="py-2 pr-3 font-medium text-neutral-900">
                    {user.name}
                    {user.id === me.id && (
                      <span className="ml-2">
                        <Badge>You</Badge>
                      </span>
                    )}
                  </td>
                  <td className="py-2 pr-3 text-neutral-700">{user.email}</td>
                  <td className="py-2 pr-3">
                    <Badge tone={user.isAdmin ? "blue" : "gray"}>{user.roleName}</Badge>
                  </td>
                  <td className="py-2 pr-3">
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
                  </td>
                  <td className="py-2 text-right whitespace-nowrap">
                    <span className="inline-flex flex-wrap justify-end gap-1">
                      <Button
                        variant="ghost"
                        aria-label={`Change role of ${user.name}`}
                        onClick={() => {
                          setNotice(null);
                          setAction({ kind: "role", user });
                        }}
                      >
                        Role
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
                              setNotice(null);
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
                          setNotice(null);
                          setAction({ kind: "delete", user });
                        }}
                      >
                        Delete
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    );
  }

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
              setNotice(null);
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
      {notice && (
        <div className="mb-4">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      {content}
      {action?.kind === "add" && (
        <AddUserDialog
          roles={roles.data?.roles ?? []}
          emailEnabled={emailEnabled === true}
          onClose={close}
          onCreated={async ({ user, link, delivery }) => {
            await reload();
            setAction({ kind: "link", user, link, delivery: delivery ?? null });
          }}
        />
      )}
      {action?.kind === "role" && (
        <RoleDialog
          user={action.user}
          roles={roles.data?.roles ?? []}
          onClose={close}
          onDone={async (user) => {
            close();
            await reload();
            setNotice({ tone: "success", text: `${user.name} now has the role ${user.roleName}.` });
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
            setNotice({ tone: "success", text: `${action.user.name} was disabled.` });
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
            setNotice({ tone: "success", text });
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

async function patchUser(
  id: string,
  body: { name?: string; roleId?: string; status?: UserJson["status"] },
): Promise<UserJson> {
  const result = await api<{ user: UserJson }>(`/api/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body,
  });
  return result.user;
}

const roleOptions = (roles: RoleJson[]) =>
  roles.map((role) => ({
    value: role.id,
    label: role.isAdmin ? `${role.name} (admin)` : role.name,
  }));

const EMAIL = /^[^\s@]+@[^\s@]+$/;

function AddUserDialog({
  roles,
  emailEnabled,
  onClose,
  onCreated,
}: {
  roles: RoleJson[];
  emailEnabled: boolean;
  onClose: () => void;
  onCreated: (created: CreatedUser) => Promise<void>;
}) {
  const firstOther = roles.find((role) => !role.isAdmin) ?? roles[0];
  const [form, setForm] = useState({ name: "", email: "", roleId: firstOther?.id ?? "" });
  const [errors, setErrors] = useState<{ name?: string; email?: string; roleId?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const roleId = form.roleId || firstOther?.id || "";

  async function submit() {
    const name = form.name.trim();
    const email = form.email.trim().toLowerCase();
    const problems: typeof errors = {};
    if (!name) problems.name = "Enter a name.";
    if (!EMAIL.test(email)) problems.email = "Enter an email address.";
    if (!roleId) problems.roleId = "Choose a role.";
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<CreatedUser>(USERS_KEY, {
        method: "POST",
        body: { name, email, roleId },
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
      <SelectField
        label="Role"
        value={roleId}
        error={errors.roleId}
        options={roleOptions(roles)}
        onChange={(event) => setForm({ ...form, roleId: event.target.value })}
      />
      {error && <Alert>{error}</Alert>}
    </FormDialog>
  );
}

function RoleDialog({
  user,
  roles,
  onClose,
  onDone,
}: {
  user: UserJson;
  roles: RoleJson[];
  onClose: () => void;
  onDone: (user: UserJson) => Promise<void>;
}) {
  const [roleId, setRoleId] = useState(user.roleId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await onDone(await patchUser(user.id, { roleId }));
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Change the role of ${user.name}`}
      description={TOKEN_NOTE}
      submitLabel="Change role"
      busy={busy}
      submitDisabled={roleId === user.roleId}
      onSubmit={() => void submit()}
    >
      <SelectField
        label="Role"
        value={roleId}
        options={roleOptions(roles)}
        onChange={(event) => setRoleId(event.target.value)}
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
