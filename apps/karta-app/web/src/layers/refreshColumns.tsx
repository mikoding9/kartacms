/**
 * Refresh captures a table's columns again (D-132). The server refuses with
 * 409 `columns_no_longer_fit` when a row rule, the feature-id column or the
 * time attribute uses a column that is gone; this dialog names them, and its
 * Confirm retries with `allowDroppedColumns`, which removes them (fail closed).
 * Only an admin removes a row rule (D-169), so a publisher is told that instead.
 */
import { useState } from "react";
import { ApiError } from "../api/client.ts";
import type { RefreshedColumns } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { ConfirmDialog } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { ROW_RULE_ADMIN_ONLY } from "./messages.ts";

export interface ColumnsMisfit {
  missing: string[];
  permissions: { id: string; teamId: string; teamName: string; action: string }[];
  featureIdColumn: string | null;
  timeAttribute: string | null;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** The misfit of a 409 `columns_no_longer_fit`; null for any other error. */
export function columnsMisfit(error: unknown): ColumnsMisfit | null {
  if (!(error instanceof ApiError) || error.code !== "columns_no_longer_fit") return null;
  const d = error.details;
  const permissions = Array.isArray(d.permissions)
    ? d.permissions.flatMap((p) =>
        typeof p === "object" && p !== null && typeof p.id === "string"
          ? [
              {
                id: p.id,
                teamId: typeof p.teamId === "string" ? p.teamId : "",
                teamName: typeof p.teamName === "string" ? p.teamName : String(p.teamId ?? ""),
                action: typeof p.action === "string" ? p.action : "read",
              },
            ]
          : [],
      )
    : [];
  return {
    missing: strings(d.missing),
    permissions,
    featureIdColumn: typeof d.featureIdColumn === "string" ? d.featureIdColumn : null,
    timeAttribute: typeof d.timeAttribute === "string" ? d.timeAttribute : null,
  };
}

const ACTION_WORD: Record<string, string> = { read: "read", export: "export", write: "edit" };

const quoted = (names: readonly string[]) => names.map((n) => `“${n}”`).join(", ");

export function useDroppedColumnsConfirm() {
  const [pending, setPending] = useState<{
    misfit: ColumnsMisfit;
    retry: () => Promise<void>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const canAdminister = can(useCurrentUser(), "administer");

  /** True when `error` is the 409 and it was dealt with here; the dialog's Confirm calls `retry`. */
  function intercept(error: unknown, retry: () => Promise<void>): boolean {
    const misfit = columnsMisfit(error);
    if (!misfit) return false;
    if (!canAdminister && misfit.permissions.length > 0) {
      toast.error(ROW_RULE_ADMIN_ONLY);
      return true;
    }
    setPending({ misfit, retry });
    return true;
  }

  async function confirm() {
    const current = pending;
    if (!current) return;
    setBusy(true);
    try {
      await current.retry();
    } finally {
      setBusy(false);
      setPending((now) => (now === current ? null : now));
    }
  }

  const misfit = pending?.misfit;
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(next) => !next && !busy && setPending(null)}
      title="Columns this layer uses are gone"
      confirmLabel="Remove them and refresh"
      tone="danger"
      busy={busy}
      onConfirm={() => void confirm()}
    >
      {misfit && (
        <>
          {misfit.missing.length > 0 && (
            <p>
              The table no longer has {misfit.missing.length === 1 ? "the column" : "the columns"}{" "}
              {quoted(misfit.missing)}. Refreshing removes what depends on{" "}
              {misfit.missing.length === 1 ? "it" : "them"}:
            </p>
          )}
          <ul aria-label="What the refresh removes" className="mt-3 list-disc space-y-1 pl-5">
            {misfit.permissions.map((p) => (
              <li key={p.id}>
                The row rule of <span className="font-medium">{p.teamName}</span> (
                {ACTION_WORD[p.action] ?? p.action}). The team loses this access; it does not get
                the whole layer.
              </li>
            ))}
            {misfit.featureIdColumn && (
              <li>
                The feature-id column “{misfit.featureIdColumn}”: features use the primary key.
              </li>
            )}
            {misfit.timeAttribute && (
              <li>The time attribute “{misfit.timeAttribute}”: time filters stop working.</li>
            )}
          </ul>
        </>
      )}
    </ConfirmDialog>
  );

  return { intercept, dialog };
}

/** What changed, in a sentence or two; null when nothing about the columns changed. */
export function columnsSummary(columns: RefreshedColumns | null | undefined): string | null {
  if (!columns) return null;
  const parts: string[] = [];
  if (columns.added.length > 0) {
    parts.push(
      `New ${columns.added.length === 1 ? "column" : "columns"}: ${quoted(columns.added)}.`,
    );
  }
  if (columns.removed.length > 0) {
    parts.push(`Gone: ${quoted(columns.removed)}.`);
  }
  if (columns.retyped.length > 0) {
    parts.push(`Changed type: ${quoted(columns.retyped)}.`);
  }
  if (columns.geometryTypeChanged || columns.sridChanged) {
    parts.push("The geometry type or coordinate system changed.");
  }
  const removed = columns.removedPermissions.length;
  if (removed > 0) {
    parts.push(removed === 1 ? "1 row rule was removed." : `${removed} row rules were removed.`);
  }
  if (columns.reset.includes("feature_id_column")) parts.push("The feature-id column was reset.");
  if (columns.reset.includes("time_attribute")) parts.push("The time attribute was reset.");
  for (const warning of columns.styleWarnings) {
    parts.push(`The style “${warning.styleName}” still reads ${quoted(warning.columns)}.`);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}
