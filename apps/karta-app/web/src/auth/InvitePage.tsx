/**
 * /invite/:token and /reset-password/:token (D-082), outside the signed-in
 * shell: the user sets their own password on a one-time link an admin handed
 * over, then signs in. Unknown, used and expired links all read the same.
 */
import { type FormEvent, useState } from "react";
import useSWR from "swr";
import { useLocation } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { InvitationInfo } from "../api/types.ts";
import { Logo } from "../brand/Logo.tsx";
import { Alert, Button, Spinner, TextField } from "../ui/index.tsx";

/** The server's minimum (MIN_PASSWORD_LENGTH) and maximum. */
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 128;

export const EXPIRED_LINK =
  "This link has expired or was already used. Ask an admin for a new one.";

/** Why a new password is not acceptable yet; null when it is. */
export function passwordProblem(
  password: string,
  repeat: string,
): {
  password?: string;
  repeat?: string;
} | null {
  if (password.length < MIN_PASSWORD) {
    return { password: `Use at least ${MIN_PASSWORD} characters.` };
  }
  if (password.length > MAX_PASSWORD) {
    return { password: `Use at most ${MAX_PASSWORD} characters.` };
  }
  if (password !== repeat) return { repeat: "The passwords do not match." };
  return null;
}

/** The invitation, or null when the link is not valid (404 `invalid_link`). */
async function fetchInvitation(path: string): Promise<InvitationInfo | null> {
  try {
    return await api<InvitationInfo>(path);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function InvitePage({ token, kind }: { token: string; kind: "invite" | "reset" }) {
  const path = `/api/invitations/${encodeURIComponent(token)}`;
  const { data, error, isLoading } = useSWR<InvitationInfo | null, ApiError>(path, fetchInvitation);
  const title = kind === "invite" ? "Set your password" : "Choose a new password";

  let content: React.ReactNode;
  if (isLoading) {
    content = (
      <div className="flex justify-center py-8">
        <Spinner label="Loading" />
      </div>
    );
  } else if (error) {
    content = <Alert title="The link could not be checked">{error.message}</Alert>;
  } else if (!data) {
    content = <Alert>{EXPIRED_LINK}</Alert>;
  } else {
    content = <PasswordForm path={path} info={data} />;
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-neutral-50 p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex justify-center">
          <Logo className="h-11 w-auto" />
        </div>
        <div className="rounded-lg border border-neutral-200 bg-surface p-6 shadow-sm">
          <h1 className="mb-4 text-base font-semibold text-neutral-900">{title}</h1>
          {content}
        </div>
      </div>
    </main>
  );
}

function PasswordForm({ path, info }: { path: string; info: InvitationInfo }) {
  const [, navigate] = useLocation();
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problems, setProblems] = useState<{ password?: string; repeat?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const problem = passwordProblem(password, repeat);
    if (problem) {
      setProblems(problem);
      return;
    }
    setProblems({});
    setBusy(true);
    setError(null);
    try {
      await api<void>(path, { method: "POST", body: { password } });
      navigate("/login?notice=password-set", { replace: true });
    } catch (caught) {
      setBusy(false);
      if (caught instanceof ApiError && caught.status === 404) setError(EXPIRED_LINK);
      else if (caught instanceof ApiError && caught.code === "invalid_body") {
        setProblems({
          password: `Use ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`,
        });
      } else {
        setError(caught instanceof ApiError ? caught.message : "Something went wrong. Try again.");
      }
    }
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
      <dl className="rounded-md bg-neutral-50 p-3 text-sm">
        <dt className="sr-only">Name</dt>
        <dd className="font-medium text-neutral-900">{info.name}</dd>
        <dt className="sr-only">Email</dt>
        <dd className="text-neutral-600">{info.email}</dd>
      </dl>
      {/* For password managers: the account the password belongs to. */}
      <input type="hidden" name="username" autoComplete="username" value={info.email} />
      {error && <Alert>{error}</Alert>}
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
        label="Repeat the password"
        type="password"
        autoComplete="new-password"
        value={repeat}
        error={problems.repeat}
        onChange={(event) => setRepeat(event.target.value)}
      />
      <Button type="submit" variant="primary" busy={busy} disabled={!password || !repeat}>
        Set password
      </Button>
    </form>
  );
}
