/**
 * Layer detail › Data › the selected feature's own history (D-181), for whoever
 * may edit it: closed at first and loaded when opened, newest first, each edit
 * with what it changed and Restore.
 */
import { useState } from "react";
import useSWRInfinite from "swr/infinite";
import { formatDateTime } from "../activity/shared.tsx";
import type { ApiError } from "../api/client.ts";
import type { FieldView } from "../fields/format.ts";
import { Alert, Badge, Button, Collapsible, Spinner } from "../ui/index.tsx";
import { ACTION_TONE, EditChanges } from "./EditHistory.tsx";
import {
  EDIT_ACTION_LABEL,
  type FeatureEdit,
  type FeatureEditsPage,
  featureEditsUrl,
  type RestoreResult,
} from "./edits.ts";
import { RestoreDialog } from "./RestoreDialog.tsx";

export interface FeatureHistoryProps {
  layerId: string;
  /** The layer is a registered table. */
  registered: boolean;
  featureId: string | number;
  /** How the attributes are named (D-158). */
  fields: readonly FieldView[];
  onRestored: (result: RestoreResult) => void;
}

export function FeatureHistory(props: FeatureHistoryProps) {
  return (
    <Collapsible
      summary="History"
      className="border-t border-neutral-200 px-3 py-2"
      triggerClassName="text-sm"
    >
      <FeatureEdits {...props} />
    </Collapsible>
  );
}

function FeatureEdits({ layerId, registered, featureId, fields, onRestored }: FeatureHistoryProps) {
  const [restoring, setRestoring] = useState<FeatureEdit | null>(null);
  const { data, error, size, setSize, isValidating, mutate } = useSWRInfinite<
    FeatureEditsPage,
    ApiError
  >(
    (index, previous: FeatureEditsPage | null) => {
      if (index === 0) return featureEditsUrl(layerId, featureId);
      return previous?.next ? featureEditsUrl(layerId, featureId, previous.next) : null;
    },
    { revalidateOnFocus: false },
  );
  const edits = data?.flatMap((page) => page.edits) ?? [];
  const label = (name: string) => fields.find((field) => field.name === name)?.label ?? name;

  if (error && !data) {
    return <Alert title="The history could not be loaded">{error.message}</Alert>;
  }
  if (!data) return <Spinner label="Loading history" />;
  if (edits.length === 0) return <p className="text-sm text-neutral-600">No edits yet.</p>;
  return (
    <>
      <ol aria-label="Edits of this feature" className="space-y-3">
        {edits.map((edit) => (
          <li key={edit.id} className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-neutral-600">
              <Badge tone={ACTION_TONE[edit.action]}>{EDIT_ACTION_LABEL[edit.action]}</Badge>
              <span className="text-neutral-900">{edit.user?.name ?? "Deleted user"}</span>
              {edit.key && <span>with key “{edit.key.name}”</span>}
              <time dateTime={edit.createdAt}>{formatDateTime(edit.createdAt)}</time>
              <Button
                variant="ghost"
                className="ml-auto px-2! py-0.5! text-xs!"
                aria-label={`Restore to before ${formatDateTime(edit.createdAt)}`}
                onClick={() => setRestoring(edit)}
              >
                Restore
              </Button>
            </div>
            <EditChanges edit={edit} label={label} />
          </li>
        ))}
      </ol>
      {error && <Alert>{error.message}</Alert>}
      {data.at(-1)?.next && (
        <Button
          className="mt-3"
          busy={isValidating && size > data.length}
          onClick={() => void setSize(size + 1)}
        >
          Load more
        </Button>
      )}
      <RestoreDialog
        layerId={layerId}
        registered={registered}
        edit={restoring}
        label={label}
        onClose={() => setRestoring(null)}
        onRestored={(result) => {
          // A feature that was removed has no panel to show its history in.
          if (result.item) void mutate();
          onRestored(result);
        }}
      />
    </>
  );
}
