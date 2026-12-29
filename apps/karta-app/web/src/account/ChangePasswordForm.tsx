/**
 * The form that changes your own password, through better-auth: on the Account
 * page, and alone on the page of a temporary password (D-259). The server then
 * ends your other sessions and the keys that write (D-223).
 */
import { type FormEvent, useState } from "react";
import { ApiError, api } from "../api/client.ts";
import { MAX_PASSWORD, MIN_PASSWORD, passwordProblem } from "../auth/InvitePage.tsx";
import { Button, TextField } from "../ui/index.tsx";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function ChangePasswordForm({
  email,
  currentLabel = "Current password",
  submitLabel = "Change password",
  onChanged,
  onFailed,
}: {
  /** For password managers: the account the password belongs to. */
  email?: string | undefined;
  currentLabel?: string;
  submitLabel?: string;
  /** After the server took the new password; the form waits for it. */
  onChanged: () => void | Promise<void>;
  /** What went wrong, when no field is to blame. */
  onFailed: (message: string) => void;
}) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problems, setProblems] = useState<{
    current?: string;
    password?: string;
    repeat?: string;
  }>({});
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    const problem = passwordProblem(password, repeat);
    if (!current || problem) {
      setProblems({ ...(current ? {} : { current: "Enter your current password." }), ...problem });
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      await api("/api/auth/change-password", {
        method: "POST",
        body: { currentPassword: current, newPassword: password },
      });
      setCurrent("");
      setPassword("");
      setRepeat("");
      await onChanged();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_password") {
        setProblems({ current: "The current password is incorrect." });
      } else if (caught instanceof ApiError && /password_too_(short|long)/.test(caught.code)) {
        setProblems({ password: `Use ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.` });
      } else if (caught instanceof ApiError && caught.code === "password_unchanged") {
        // Only while the password is temporary (D-259).
        setProblems({ password: caught.message });
      } else {
        onFailed(toMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={save} noValidate>
      <input type="hidden" name="username" autoComplete="username" value={email ?? ""} readOnly />
      <TextField
        label={currentLabel}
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
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!current || !password || !repeat}
        >
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
