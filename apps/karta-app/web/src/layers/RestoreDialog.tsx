/**
 * Asks before a feature is put back to how it was before an edit (D-181). The
 * server says what would happen: how many later edits go with it, and which
 * fields don't come back. The restore is sent for the feature as it was then,
 * so a change in between is refused, and the dialog says what would happen now.
 */
import { useEffect, useState } from "react";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import { Alert, ConfirmDialog, Spinner } from "../ui/index.tsx";
import { type FeatureEdit, type RestorePlan, type RestoreResult, restoreUrl } from "./edits.ts";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function RestoreDialog({
  layerId,
  edit,
  onClose,
  onRestored,
}: {
  layerId: string;
  /** The edit to undo; null while the dialog is closed. */
  edit: Pick<FeatureEdit, "id" | "featureId"> | null;
  onClose: () => void;
  onRestored: (result: RestoreResult) => void;
}) {
  const url = edit && restoreUrl(layerId, edit.id);
  const {
    data: plan,
    error: planError,
    isValidating,
    mutate,
  } = useSWR<RestorePlan, ApiError>(url, { revalidateOnFocus: false, shouldRetryOnError: false });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another edit starts afresh.
  useEffect(() => setError(null), [url]);

  const restore = async () => {
    if (!url || !plan) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<RestoreResult>(url, {
        method: "POST",
        headers: plan.etag === null ? { "If-None-Match": "*" } : { "If-Match": `"${plan.etag}"` },
      });
      onClose();
      onRestored(result);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "edit_conflict") {
        setError("Someone changed this feature just now. This is what restoring would do now.");
        await mutate().catch(() => undefined);
      } else {
        setError(toMessage(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  const removes = plan?.action === "delete";
  return (
    <ConfirmDialog
      open={edit !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={`Restore feature ${edit?.featureId ?? ""}?`}
      confirmLabel={removes ? "Remove feature" : "Restore"}
      tone={removes ? "danger" : "primary"}
      busy={busy}
      confirmDisabled={!plan || isValidating || planError !== undefined}
      onConfirm={() => void restore()}
    >
      <div className="space-y-2">
        {planError ? (
          <Alert>
            {planError.code === "edit_conflict"
              ? "The feature is gone, or it is no longer in the rows you can edit."
              : planError.message}
          </Alert>
        ) : plan ? (
          <PlanText plan={plan} />
        ) : (
          <Spinner label="Checking what a restore would do" />
        )}
        {error && !planError && <Alert>{error}</Alert>}
      </div>
    </ConfirmDialog>
  );
}

function PlanText({ plan }: { plan: RestorePlan }) {
  return (
    <>
      <p>
        {plan.action === "update"
          ? "The feature gets the values and shape it had before this edit."
          : plan.action === "insert"
            ? "The deleted feature comes back with its id, as it was before this edit."
            : "This edit added the feature, so going back removes it."}
      </p>
      {plan.laterEdits > 0 && (
        <p className="font-medium text-neutral-900">
          {plan.laterEdits === 1
            ? "1 later edit of this feature is undone with it."
            : `${plan.laterEdits} later edits of this feature are undone with it.`}
        </p>
      )}
      {plan.leftOut.length > 0 && (
        <p>
          Left out, because the layer can't take them back:{" "}
          <span className="font-mono text-xs">{plan.leftOut.join(", ")}</span>.
        </p>
      )}
      <p>The restore is saved in the history too, so you can go back again.</p>
    </>
  );
}
