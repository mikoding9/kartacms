/**
 * Pieces shared by the map's Share dialog and Access › API keys (D-072): the
 * expiry choice, the status badge, the "shown once" secret and the revoke
 * confirmation with the D-044 note.
 */
import { useState } from "react";
import { ApiError, api } from "../api/client.ts";
import type { ApiKey, ApiKeyStatus } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { formatDate, SelectField } from "../layers/shared.tsx";
import { Alert, Badge, ConfirmDialog, CopyField, TextField } from "../ui/index.tsx";

export const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

/** How soon a revoked key stops working (D-044, D-072). */
export const REVOKE_NOTE =
  "It stops working within about 5 minutes at worst, usually within seconds.";

export const MAX_NAME = 100;
const DAY_MS = 86_400_000;
const MAX_YEARS = 5;
/** A key that writes ends within a year (D-172): the server's 366 days, less the rest of the last day. */
const MAX_WRITE_DAYS = 365;

export type ExpiryChoice = "never" | "30d" | "90d" | "1y" | "date";

export const EXPIRY_OPTIONS: { value: ExpiryChoice; label: string }[] = [
  { value: "never", label: "Never" },
  { value: "30d", label: "In 30 days" },
  { value: "90d", label: "In 90 days" },
  { value: "1y", label: "In 1 year" },
  { value: "date", label: "On a date" },
];

/** For a key that writes there is no "Never". */
const WRITE_EXPIRY_OPTIONS = EXPIRY_OPTIONS.filter((option) => option.value !== "never");

/** The last day a key can end on. */
const latestExpiry = (now: Date, writes: boolean) => {
  if (writes) {
    const last = new Date(now.getTime() + MAX_WRITE_DAYS * DAY_MS);
    last.setHours(23, 59, 59, 999);
    return last;
  }
  const limit = new Date(now);
  limit.setFullYear(limit.getFullYear() + MAX_YEARS);
  return limit;
};

/**
 * The `expiresAt` to send: null for never, else an ISO date-time. A chosen
 * date expires at the end of that day, local time; it must be after now and
 * at most 5 years ahead, or a year for a key that writes (the server's limits).
 */
export function expiresAtFor(
  choice: ExpiryChoice,
  date: string,
  now: Date = new Date(),
  writes = false,
): { ok: true; value: string | null } | { ok: false; error: string } {
  switch (choice) {
    case "never":
      if (writes) return { ok: false, error: "A key that writes must expire." };
      return { ok: true, value: null };
    case "30d":
      return { ok: true, value: new Date(now.getTime() + 30 * DAY_MS).toISOString() };
    case "90d":
      return { ok: true, value: new Date(now.getTime() + 90 * DAY_MS).toISOString() };
    case "1y": {
      if (writes) {
        return { ok: true, value: new Date(now.getTime() + MAX_WRITE_DAYS * DAY_MS).toISOString() };
      }
      const next = new Date(now);
      next.setFullYear(next.getFullYear() + 1);
      return { ok: true, value: next.toISOString() };
    }
    case "date": {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
      if (!match) return { ok: false, error: "Choose a date." };
      const end = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59);
      if (Number.isNaN(end.getTime())) return { ok: false, error: "Choose a date." };
      if (end.getTime() <= now.getTime())
        return { ok: false, error: "Choose a date in the future." };
      if (end.getTime() > latestExpiry(now, writes).getTime()) {
        return {
          ok: false,
          error: `Choose a date at most ${writes ? "a year" : `${MAX_YEARS} years`} ahead.`,
        };
      }
      return { ok: true, value: end.toISOString() };
    }
  }
}

/** `YYYY-MM-DD` in local time, for the date input's min and max. */
const localDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export interface KeyFormState {
  name: string;
  expiry: ExpiryChoice;
  date: string;
}

export const EMPTY_KEY_FORM: KeyFormState = { name: "", expiry: "never", date: "" };

export interface KeyFormErrors {
  name?: string;
  /** Said on the date when one is chosen, else on the choice. */
  expiry?: string;
}

/** Validates the form; the body to send, or the errors to show. */
export function keyFormBody(
  form: KeyFormState,
  now: Date = new Date(),
  writes = false,
):
  | { ok: true; body: { name: string; expiresAt: string | null } }
  | { ok: false; errors: KeyFormErrors } {
  const name = form.name.trim();
  const errors: KeyFormErrors = {};
  if (name === "") errors.name = "Give the key a name.";
  else if (name.length > MAX_NAME) errors.name = `At most ${MAX_NAME} characters.`;
  const expiry = expiresAtFor(form.expiry, form.date, now, writes);
  if (!expiry.ok) errors.expiry = expiry.error;
  if (errors.name || errors.expiry || !expiry.ok) return { ok: false, errors };
  return { ok: true, body: { name, expiresAt: expiry.value } };
}

/** The name and expiry fields of a new key. */
export function KeyFormFields({
  form,
  onChange,
  errors = {},
  nameDescription,
  writes = false,
}: {
  form: KeyFormState;
  onChange: (form: KeyFormState) => void;
  errors?: KeyFormErrors;
  nameDescription?: string;
  /** A key that writes must expire, within a year. */
  writes?: boolean;
}) {
  const now = new Date();
  return (
    <>
      <TextField
        label="Name"
        value={form.name}
        maxLength={MAX_NAME}
        error={errors.name}
        description={nameDescription}
        onChange={(event) => onChange({ ...form, name: event.target.value })}
      />
      <SelectField
        label="Expires"
        value={form.expiry}
        options={writes ? WRITE_EXPIRY_OPTIONS : EXPIRY_OPTIONS}
        error={form.expiry === "date" ? undefined : errors.expiry}
        description={writes ? "A key that writes must expire, within a year." : undefined}
        onChange={(event) => onChange({ ...form, expiry: event.target.value as ExpiryChoice })}
      />
      {form.expiry === "date" && (
        <TextField
          label="Expiry date"
          type="date"
          value={form.date}
          min={localDate(new Date(now.getTime() + DAY_MS))}
          max={localDate(latestExpiry(now, writes))}
          error={errors.expiry}
          description="The key stops working at the end of this day."
          onChange={(event) => onChange({ ...form, date: event.target.value })}
        />
      )}
    </>
  );
}

const STATUS: Record<ApiKeyStatus, { label: string; tone: "green" | "amber" | "gray" }> = {
  active: { label: "Active", tone: "green" },
  expired: { label: "Expired", tone: "amber" },
  revoked: { label: "Revoked", tone: "gray" },
};

export function KeyStatusBadge({ status }: { status: ApiKeyStatus }) {
  const { label, tone } = STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

/** How a key is shown in lists: its public prefix, never the secret. */
export const keyHint = (key: Pick<ApiKey, "prefix">) => `karta_${key.prefix}_…`;

export const expiryText = (key: Pick<ApiKey, "expiresAt">) =>
  key.expiresAt ? formatDate(key.expiresAt) : "Never";

/** The whole key, once, with a warning that it is not shown again. */
export function SecretOnce({ secret, children }: { secret: string; children?: React.ReactNode }) {
  return (
    <div className="space-y-3">
      <Alert tone="success" title="Key created">
        Copy it now. It will not be shown again; {APP_NAME} keeps only a hash of it.
      </Alert>
      <CopyField label="Key" value={secret} />
      {children}
    </div>
  );
}

/** Confirms and revokes a key; `onRevoked` gets the updated key. */
export function RevokeKeyDialog({
  apiKey,
  onClose,
  onRevoked,
}: {
  apiKey: ApiKey | null;
  onClose: () => void;
  onRevoked: (key: ApiKey) => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function revoke() {
    if (!apiKey) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ key: ApiKey }>(
        `/api/api-keys/${encodeURIComponent(apiKey.id)}/revoke`,
        { method: "POST" },
      );
      await onRevoked(result.key);
    } catch (caught) {
      setError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConfirmDialog
      open={apiKey !== null}
      onOpenChange={(open) => {
        if (!open && !busy) {
          setError(null);
          onClose();
        }
      }}
      title={`Revoke “${apiKey?.name ?? ""}”?`}
      confirmLabel="Revoke key"
      tone="danger"
      busy={busy}
      onConfirm={revoke}
    >
      <p>
        {REVOKE_NOTE} Map tokens already given out for it last their few remaining minutes. A
        revoked key cannot be used again.
      </p>
      {error && (
        <div className="mt-3">
          <Alert>{error}</Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}
