/**
 * The form that changes your own password, through better-auth: on the Account
 * page, and alone on the page of a temporary password (D-259). The server then
 * ends your other sessions and the keys that write (D-223).
 */
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { ApiError, api, CHANGE_PASSWORD_PATH } from "../api/client.ts";
import { MAX_PASSWORD, MIN_PASSWORD, passwordProblem } from "../auth/InvitePage.tsx";
import { Button, TextField } from "../ui/index.tsx";

type Problems = { current?: string; password?: string; repeat?: string };
/** In the order of the form: the first one with a problem gets the focus. */
const FIELDS = ["current", "password", "repeat"] as const;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function ChangePasswordForm({
  email,
  autoFocus = false,
  currentLabel = "Current password",
  missingCurrent = "Enter your current password.",
  wrongCurrent = "The current password is incorrect.",
  submitLabel = "Change password",
  note,
  onChanged,
  onFailed,
}: {
  /** For password managers: the account the password belongs to. */
  email?: string | undefined;
  /** Where the form is the whole page: the first field has the focus at load. */
  autoFocus?: boolean;
  currentLabel?: string;
  /** The errors of the first field, in the words of its label. */
  missingCurrent?: string;
  wrongCurrent?: string;
  submitLabel?: string;
  /** What else the change does, said before the button. */
  note?: ReactNode;
  /** After the server took the new password; the form waits for it. */
  onChanged: () => void | Promise<void>;
  /** What went wrong, when no field is to blame. */
  onFailed: (message: string) => void;
}) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problems, setProblems] = useState<Problems>({});
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const field = (name: (typeof FIELDS)[number]) =>
    form.current?.querySelector<HTMLInputElement>(`input[name="${name}"]`);

  useEffect(() => {
    if (autoFocus) form.current?.querySelector<HTMLInputElement>('input[name="current"]')?.focus();
  }, [autoFocus]);

  // A refused submit: to the first field that says why, once it is enabled again.
  const refused = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `field` reads the form as it is now.
  useEffect(() => {
    if (!refused.current || busy) return;
    refused.current = false;
    const first = FIELDS.find((name) => problems[name]);
    if (first) field(first)?.focus();
  }, [problems, busy]);

  const refuse = (found: Problems) => {
    refused.current = true;
    setProblems(found);
  };
  const said = FIELDS.map((name) => problems[name]).find(Boolean);

  async function save(event: FormEvent) {
    event.preventDefault();
    const problem = passwordProblem(password, repeat);
    if (!current || problem) {
      refuse({ ...(current ? {} : { current: missingCurrent }), ...problem });
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      await api(CHANGE_PASSWORD_PATH, {
        method: "POST",
        body: { currentPassword: current, newPassword: password },
      });
      setCurrent("");
      setPassword("");
      setRepeat("");
      await onChanged();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_password") {
        refuse({ current: wrongCurrent });
      } else if (caught instanceof ApiError && /password_too_(short|long)/.test(caught.code)) {
        refuse({ password: `Use ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.` });
      } else if (caught instanceof ApiError && caught.code === "password_unchanged") {
        // Only while the password is temporary (D-259).
        refuse({ password: caught.message });
      } else if (caught instanceof ApiError && caught.status === 401) {
        // The session is gone: the sign-in page is already on its way (RequireSession).
      } else {
        onFailed(toMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form ref={form} className="space-y-4" onSubmit={save} noValidate>
      {/* The error under a field is read with the field; this says it at once, and again when it changes. */}
      {said && (
        <p role="alert" className="sr-only">
          {said}
        </p>
      )}
      <input type="hidden" name="username" autoComplete="username" value={email ?? ""} readOnly />
      <TextField
        label={currentLabel}
        name="current"
        type="password"
        autoComplete="current-password"
        value={current}
        error={problems.current}
        onChange={(event) => setCurrent(event.target.value)}
      />
      <TextField
        label="New password"
        name="password"
        type="password"
        autoComplete="new-password"
        // One of the two at a time: the error says the same and more.
        description={problems.password ? undefined : `At least ${MIN_PASSWORD} characters.`}
        value={password}
        error={problems.password}
        onChange={(event) => setPassword(event.target.value)}
      />
      <TextField
        label="Repeat the new password"
        name="repeat"
        type="password"
        autoComplete="new-password"
        value={repeat}
        error={problems.repeat}
        onChange={(event) => setRepeat(event.target.value)}
      />
      {note && <p className="text-sm text-neutral-600">{note}</p>}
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
