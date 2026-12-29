/**
 * /account (everyone, D-082): your name, your password, your role and teams, a link to
 * your API keys and the colour theme of this browser (D-115). The password is changed through better-auth, and the server
 * then ends your other sessions and the keys that write (D-223).
 */
import { type FormEvent, useState } from "react";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { RoleBadge } from "../access/roles.tsx";
import { ApiError, api } from "../api/client.ts";
import type { CurrentUser } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SESSION_KEY } from "../auth/session.ts";
import { Card } from "../layers/shared.tsx";
import { ThemePicker } from "../theme/ThemeControls.tsx";
import { Button, PageHeader, TextField } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { ChangePasswordForm } from "./ChangePasswordForm.tsx";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function AccountPage() {
  const user = useCurrentUser();
  return (
    <div>
      <PageHeader
        title="Account"
        badges={<RoleBadge role={user.role} />}
        description={user.email}
      />
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <NameSection user={user} />
          <Card title="Appearance">
            <div className="space-y-2">
              <ThemePicker />
              <p className="text-sm text-neutral-600">
                System follows your device. Saved in this browser only.
              </p>
            </div>
          </Card>
          <Card title="Role and teams">
            <p className="flex items-center gap-2 text-sm text-neutral-700">
              <RoleBadge role={user.role} />
              {can(user, "administer")
                ? "Admins see and change everything."
                : "Your role says what you may do. Only admins change it, and your teams."}
            </p>
            {!can(user, "administer") && (
              <p className="mt-2 text-sm text-neutral-700">
                {user.teams.length > 0
                  ? `Your teams: ${user.teams.map((team) => team.name).join(", ")}. They decide which layers and maps you work with.`
                  : "You're not in a team yet, so you see public layers only."}
              </p>
            )}
          </Card>
        </div>
        <div className="space-y-6">
          <PasswordSection />
          <Card title="API keys">
            <p className="text-sm text-neutral-700">
              Personal keys let QGIS and scripts work as you, without signing in.{" "}
              <Link href="/access/api-keys" className="link-inline">
                Your API keys
              </Link>
            </p>
          </Card>
        </div>
      </div>
    </div>
  );
}

function NameSection({ user }: { user: CurrentUser }) {
  const { mutate } = useSWRConfig();
  const [name, setName] = useState(user.name);
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();

  async function save(event: FormEvent) {
    event.preventDefault();
    if (trimmed === "" || trimmed === user.name) return;
    setBusy(true);
    try {
      const result = await api<{ user: CurrentUser }>("/api/me", {
        method: "PATCH",
        body: { name: trimmed },
      });
      await mutate(SESSION_KEY, result.user, { revalidate: false });
      setName(result.user.name);
      toast.success("Saved.");
    } catch (caught) {
      toast.error(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Name">
      <form className="space-y-4" onSubmit={save} noValidate>
        <TextField
          label="Name"
          value={name}
          maxLength={100}
          autoComplete="name"
          error={trimmed === "" ? "Enter a name." : undefined}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <div className="flex justify-end">
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={trimmed === "" || trimmed === user.name}
          >
            Save
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PasswordSection() {
  const user = useCurrentUser();
  return (
    <Card
      title="Password"
      description="Changing it signs you out everywhere else and revokes your API keys that can write."
    >
      <ChangePasswordForm
        email={user.email}
        onChanged={() => void toast.success("Password changed.")}
        onFailed={(message) => void toast.error(message)}
      />
    </Card>
  );
}
