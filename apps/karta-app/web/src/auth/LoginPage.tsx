import type { FormEvent } from "react";
import { useState } from "react";
import { Redirect, useSearch } from "wouter";
import { ApiError } from "../api/client.ts";
import { Logo } from "../brand/Logo.tsx";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button, Spinner, TextField } from "../ui/index.tsx";
import { safeNextPath, useSession } from "./session.ts";

/** A human message for a failed sign-in. */
export function signInErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong. Please try again.";
  if (error.status === 0)
    return `${APP_NAME} cannot be reached. Check your connection and try again.`;
  if (error.status === 429) return "Too many sign-in attempts. Wait a minute and try again.";
  if (
    error.code === "failed_to_create_session" ||
    error.code === "banned_user" ||
    error.status === 403
  ) {
    return "This account is disabled. Ask an administrator to enable it.";
  }
  if (error.status === 401 || error.code === "invalid_email_or_password") {
    return "The email or password is incorrect.";
  }
  return "Signing in failed. Please try again.";
}

export function LoginPage() {
  const { user, isLoading, signIn } = useSession();
  const params = new URLSearchParams(useSearch());
  const next = safeNextPath(params.get("next"));
  // Set by the invite and reset pages after a password was set (D-082).
  const passwordSet = params.get("notice") === "password-set";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Signed in already, or just now: go where the user was heading.
  if (user) return <Redirect to={next} replace />;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(email.trim(), password);
    } catch (caught) {
      setError(signInErrorMessage(caught));
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex justify-center">
          <Logo className="h-11 w-auto" />
        </div>
        <div className="rounded-lg border border-gray-200 bg-surface p-6 shadow-sm">
          <h1 className="mb-4 text-base font-semibold text-gray-900">Sign in</h1>
          {user === undefined && isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner label="Loading" />
            </div>
          ) : (
            <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
              {passwordSet && !error && (
                <Alert tone="success">Your password is set. Sign in with it.</Alert>
              )}
              {error && <Alert>{error}</Alert>}
              <TextField
                label="Email"
                name="email"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              <TextField
                label="Password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <Button
                type="submit"
                variant="primary"
                busy={busy}
                disabled={!email.trim() || !password}
              >
                Sign in
              </Button>
            </form>
          )}
        </div>
        <p className="mt-4 text-center text-xs text-gray-500">
          Accounts are created by an admin. Forgot your password? Ask an admin for a reset link.
        </p>
      </div>
    </main>
  );
}
