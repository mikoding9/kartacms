/**
 * /account (everyone, D-082): your name, your password, your role, a link to
 * your API keys and the colour theme of this browser (D-115). The password is changed through better-auth, which also
 * signs out your other sessions.
 */
import { type FormEvent, useState } from "react";
import { LuCheck } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { CurrentUser } from "../api/types.ts";
import { MAX_PASSWORD, MIN_PASSWORD, passwordProblem } from "../auth/InvitePage.tsx";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SESSION_KEY } from "../auth/session.ts";
import { Card } from "../layers/shared.tsx";
import { ThemePicker } from "../theme/ThemeControls.tsx";
import { Alert, Badge, Button, PageHeader, TextField } from "../ui/index.tsx";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

function Saved({ text }: { text: string }) {
  return (
    <p role="status" className="flex items-center gap-1 text-sm text-green-700">
      <LuCheck className="size-4" aria-hidden /> {text}
    </p>
  );
}

export function AccountPage() {
  const user = useCurrentUser();
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Account" description={user.email} />
      <div className="space-y-6">
        <NameSection user={user} />
        <PasswordSection />
        <Card title="Role">
          <p className="flex items-center gap-2 text-sm text-neutral-700">
            <Badge tone={user.isAdmin ? "blue" : "gray"}>{user.roleName}</Badge>
            {user.isAdmin
              ? "Admins see and change everything."
              : "Your role decides which layers you can read. Only admins change it."}
          </p>
        </Card>
        <Card title="Appearance">
          <div className="space-y-2">
            <ThemePicker />
            <p className="text-sm text-neutral-600">
              System follows your device. Saved in this browser only.
            </p>
          </div>
        </Card>
        <Card title="API keys">
          <p className="text-sm text-neutral-700">
            Personal keys let QGIS and scripts read what you can read.{" "}
            <Link href="/access/api-keys" className="text-link hover:underline">
              Your API keys
            </Link>
          </p>
        </Card>
      </div>
    </div>
  );
}

function NameSection({ user }: { user: CurrentUser }) {
  const { mutate } = useSWRConfig();
  const [name, setName] = useState(user.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const trimmed = name.trim();

  async function save(event: FormEvent) {
    event.preventDefault();
    if (trimmed === "" || trimmed === user.name) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const result = await api<{ user: CurrentUser }>("/api/me", {
        method: "PATCH",
        body: { name: trimmed },
      });
      await mutate(SESSION_KEY, result.user, { revalidate: false });
      setName(result.user.name);
      setSaved(true);
    } catch (caught) {
      setError(toMessage(caught));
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
            setSaved(false);
            setName(event.target.value);
          }}
        />
        {error && <Alert>{error}</Alert>}
        {saved && <Saved text="Saved" />}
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
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problems, setProblems] = useState<{
    current?: string;
    password?: string;
    repeat?: string;
  }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    const problem = passwordProblem(password, repeat);
    if (!current || problem) {
      setProblems({ ...(current ? {} : { current: "Enter your current password." }), ...problem });
      return;
    }
    setProblems({});
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await api("/api/auth/change-password", {
        method: "POST",
        body: { currentPassword: current, newPassword: password, revokeOtherSessions: true },
      });
      setCurrent("");
      setPassword("");
      setRepeat("");
      setSaved(true);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_password") {
        setProblems({ current: "The current password is incorrect." });
      } else if (caught instanceof ApiError && /password_too_(short|long)/.test(caught.code)) {
        setProblems({ password: `Use ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.` });
      } else {
        setError(toMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Password" description="Changing it signs you out everywhere else.">
      <form className="space-y-4" onSubmit={save} noValidate>
        <input type="hidden" name="username" autoComplete="username" />
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={current}
          error={problems.current}
          onChange={(event) => setCurrent(event.target.value)}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          description={`At least ${MIN_PASSWORD} characters.`}
          value={password}
          error={problems.password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <TextField
          label="Repeat the new password"
          type="password"
          autoComplete="new-password"
          value={repeat}
          error={problems.repeat}
          onChange={(event) => setRepeat(event.target.value)}
        />
        {error && <Alert>{error}</Alert>}
        {saved && <Saved text="Password changed" />}
        <div className="flex justify-end">
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!current || !password || !repeat}
          >
            Change password
          </Button>
        </div>
      </form>
    </Card>
  );
}
