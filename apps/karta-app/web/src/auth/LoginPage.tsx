import { Button as BaseButton } from "@base-ui/react/button";
import type { FormEvent } from "react";
import { useState } from "react";
import { Redirect, useSearch } from "wouter";
import { ApiError, api } from "../api/client.ts";
import { useEmailEnabled, useSso } from "../api/health.ts";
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

/**
 * A human message for a single sign-on that came back refused (D-137): the
 * callback redirects to /login with `?error=`.
 */
export function ssoErrorMessage(code: string): string {
  switch (code) {
    case "signup_disabled":
      return `You have no ${APP_NAME} account yet. Ask an administrator to invite you with the email address you use there.`;
    case "account_not_linked":
      return "Your sign-in service did not confirm your email address, so it cannot be matched to your account. Ask an administrator.";
    case "unable_to_create_session":
      return "This account is disabled, or your groups give it no role. Ask an administrator.";
    case "unable_to_create_user":
      return "No role is set for new accounts. Ask an administrator.";
    default:
      return "Single sign-on failed. Please try again.";
  }
}

/** What the forgot-password form always says after the server accepted it (D-120). */
export const RESET_REQUESTED =
  "If an account uses that address, a link to set a new password is on its way. The email says how long it works.";

/** A human message for a failed forgot-password request; 429 and 404 carry the server's message. */
export function resetRequestErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong. Please try again.";
  if (error.status === 0)
    return `${APP_NAME} cannot be reached. Check your connection and try again.`;
  if (error.code === "rate_limited") return error.message;
  if (error.code === "email_off") return "Email is not set up on this server.";
  return "Sending the link failed. Please try again.";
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
  const emailEnabled = useEmailEnabled() === true;
  const sso = useSso();
  const ssoError = params.get("error");
  const [forgot, setForgot] = useState(false);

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
    <main className="flex min-h-screen items-center justify-center bg-neutral-50 p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex justify-center">
          <Logo className="h-11 w-auto" />
        </div>
        <div className="rounded-lg border border-neutral-200 bg-surface p-6 shadow-sm">
          <h1 className="mb-4 text-base font-semibold text-neutral-900">
            {forgot && emailEnabled ? "Forgot password" : "Sign in"}
          </h1>
          {forgot && emailEnabled ? (
            <ForgotPasswordForm initialEmail={email} onBack={() => setForgot(false)} />
          ) : user === undefined && isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner label="Loading" />
            </div>
          ) : (
            <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
              {passwordSet && !error && (
                <Alert tone="success">Your password is set. Sign in with it.</Alert>
              )}
              {error && <Alert>{error}</Alert>}
              {ssoError && !error && <Alert>{ssoErrorMessage(ssoError)}</Alert>}
              {sso && (
                <>
                  <SsoButton name={sso.name} next={next} onError={setError} />
                  <div className="flex items-center gap-3 text-xs text-neutral-500">
                    <span className="h-px flex-1 bg-neutral-200" />
                    or with a password
                    <span className="h-px flex-1 bg-neutral-200" />
                  </div>
                </>
              )}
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
              {emailEnabled && (
                <BaseButton
                  type="button"
                  className="self-center text-sm text-link hover:underline"
                  onClick={() => {
                    setError(null);
                    setForgot(true);
                  }}
                >
                  Forgot password?
                </BaseButton>
              )}
            </form>
          )}
        </div>
        <p className="mt-4 text-center text-xs text-neutral-500">
          {emailEnabled
            ? "Accounts are created by an admin."
            : "Accounts are created by an admin. Forgot your password? Ask an admin for a reset link."}
        </p>
      </div>
    </main>
  );
}

/**
 * Starts single sign-on (D-137): the server answers the provider's URL, and the
 * provider sends the browser back to `next`, or to this page with `?error=`.
 */
function SsoButton({
  name,
  next,
  onError,
}: {
  name: string;
  next: string;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try {
      const back = next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
      const { url } = await api<{ url: string }>("/api/auth/sign-in/social", {
        method: "POST",
        body: { provider: "oidc", callbackURL: next, errorCallbackURL: back },
      });
      window.location.assign(url);
    } catch (caught) {
      onError(
        caught instanceof ApiError && caught.status === 429
          ? "Too many sign-in attempts. Wait a minute and try again."
          : "Single sign-on is not available right now. Try again, or sign in with a password.",
      );
      setBusy(false);
    }
  };
  return (
    <Button type="button" busy={busy} onClick={start}>
      Sign in with {name}
    </Button>
  );
}

/** Asks for a reset link by email (POST /api/password-resets, D-120). */
function ForgotPasswordForm({
  initialEmail,
  onBack,
}: {
  initialEmail: string;
  onBack: () => void;
}) {
  const [email, setEmail] = useState(initialEmail.trim());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/api/password-resets", { method: "POST", body: { email: email.trim() } });
      setSent(true);
    } catch (caught) {
      setError(resetRequestErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const back = (
    <BaseButton
      type="button"
      className="self-center text-sm text-link hover:underline"
      onClick={onBack}
    >
      Back to sign in
    </BaseButton>
  );

  if (sent) {
    return (
      <div className="flex flex-col gap-4">
        <Alert tone="success">{RESET_REQUESTED}</Alert>
        {back}
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
      <p className="text-sm text-neutral-600">
        Enter the email you sign in with. {APP_NAME} emails you a link to set a new password.
      </p>
      {error && <Alert>{error}</Alert>}
      <TextField
        label="Email"
        name="email"
        type="email"
        autoComplete="username"
        required
        autoFocus
        value={email}
        onChange={(event) => setEmail(event.target.value)}
      />
      <Button type="submit" variant="primary" busy={busy} disabled={!email.trim()}>
        Send reset link
      </Button>
      {back}
    </form>
  );
}
