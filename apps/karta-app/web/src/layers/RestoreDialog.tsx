/**
 * Asks before a feature is put back to how it was before an edit (D-181). The
 * server says what would happen: how many later edits go with it, and which
 * fields don't come back. The restore is sent for the feature as it was then,
 * so a change in between is refused, and the dialog says what would happen now.
 * In a registered table only what Karta changed goes back (D-193): a field someone
 * changed elsewhere since is listed, and stays as it is unless it is ticked.
 */
import { useEffect, useId, useState } from "react";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Checkbox, ConfirmDialog, Spinner } from "../ui/index.tsx";
import { EditValue } from "./EditValue.tsx";
import {
  type ChangedElsewhere,
  type FeatureEdit,
  type RestorePlan,
  type RestoreResult,
  restoreUrl,
} from "./edits.ts";

const FEATURE_GONE =
  "The feature isn't in the table any more, so it can't be restored: nothing is added to a registered table.";

const toMessage = (error: unknown) =>
  !(error instanceof ApiError)
    ? "Something went wrong. Try again."
    : error.code === "feature_gone"
      ? FEATURE_GONE
      : error.message;

export function RestoreDialog({
  layerId,
  registered = false,
  edit,
  label = (name) => name,
  onClose,
  onRestored,
}: {
  layerId: string;
  /** The layer is a registered table. */
  registered?: boolean;
  /** The edit to undo; null while the dialog is closed. */
  edit: Pick<FeatureEdit, "id" | "featureId"> | null;
  /** How an attribute is named; as it is by default. */
  label?: (name: string) => string;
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
  // What to put back although someone changed it elsewhere, for the feature as it was
  // shown: once that changed, each tick is asked for again. Null stands for the shape.
  const [ticked, setTicked] = useState<{ of: string; fields: (string | null)[] } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another edit, or the same one again, starts afresh.
  useEffect(() => {
    setError(null);
    setTicked(null);
  }, [url]);
  const shown = `${url} ${plan?.etag}`;
  const overwrite = ticked?.of === shown ? ticked.fields : [];

  const restore = async () => {
    if (!url || !plan) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<RestoreResult>(url, {
        method: "POST",
        headers: plan.etag === null ? { "If-None-Match": "*" } : { "If-Match": `"${plan.etag}"` },
        ...(overwrite.length > 0 && {
          body: {
            overwrite: {
              fields: overwrite.filter((field) => field !== null),
              shape: overwrite.includes(null),
            },
          },
        }),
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
      confirmDisabled={
        !plan ||
        isValidating ||
        planError !== undefined ||
        (plan.onlyElsewhere && overwrite.length === 0)
      }
      onConfirm={() => void restore()}
    >
      <div className="space-y-2">
        {planError ? (
          <Alert>
            {planError.code === "edit_conflict"
              ? "The feature is gone, or it is no longer in the rows you can edit."
              : toMessage(planError)}
          </Alert>
        ) : plan ? (
          <>
            <PlanText plan={plan} registered={registered} />
            {plan.changedElsewhere.length > 0 && (
              <Elsewhere
                changes={plan.changedElsewhere}
                only={plan.onlyElsewhere}
                label={label}
                overwrite={overwrite}
                onOverwrite={(fields) => setTicked({ of: shown, fields })}
              />
            )}
          </>
        ) : (
          <Spinner label="Checking what a restore would do" />
        )}
        {error && !planError && <Alert>{error}</Alert>}
      </div>
    </ConfirmDialog>
  );
}

function Elsewhere({
  changes,
  only,
  label,
  overwrite,
  onOverwrite,
}: {
  changes: ChangedElsewhere[];
  /** Nothing else would go back. */
  only: boolean;
  label: (name: string) => string;
  overwrite: (string | null)[];
  onOverwrite: (fields: (string | null)[]) => void;
}) {
  const headingId = useId();
  return (
    <fieldset aria-labelledby={headingId} className="space-y-2 rounded-md bg-neutral-50 p-3">
      <p id={headingId}>
        {only
          ? `All of it was changed again outside ${APP_NAME}. Tick what should go back all the same:`
          : `Changed outside ${APP_NAME} since. These stay as they are now, unless you tick them:`}
      </p>
      {changes.map(({ field, now, restored }) => (
        <Checkbox
          key={field === null ? "shape" : `field ${field}`}
          label={field === null ? "Shape" : label(field)}
          description={
            field === null ? (
              "Put the old shape back"
            ) : (
              <span className="break-words">
                <EditValue value={now} /> → <EditValue value={restored} />
              </span>
            )
          }
          checked={overwrite.includes(field)}
          onCheckedChange={(checked) =>
            onOverwrite(
              checked ? [...overwrite, field] : overwrite.filter((other) => other !== field),
            )
          }
        />
      ))}
    </fieldset>
  );
}

function PlanText({ plan, registered }: { plan: RestorePlan; registered: boolean }) {
  return (
    <>
      <p>
        {plan.action === "update"
          ? registered
            ? "What this edit changed goes back to how it was before. The rest of the feature stays as it is."
            : "The feature gets the values and shape it had before this edit."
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
