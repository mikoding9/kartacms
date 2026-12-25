/**
 * Layer detail › Data › Edit history (managers, D-128): every saved feature
 * edit, newest first, each expandable to the attributes it changed and whether
 * the geometry changed. Paged by cursor with "Load more". Restore puts the
 * feature back to how it was before an edit (D-181), for who may edit the layer.
 */
import { Fragment, useState } from "react";
import { LuChevronDown, LuChevronRight } from "react-icons/lu";
import { useSWRConfig } from "swr";
import useSWRInfinite from "swr/infinite";
import { keyHint } from "../access/keys.tsx";
import { formatDateTime } from "../activity/shared.tsx";
import type { Layer } from "../api/types.ts";
import { Alert, Badge, Button, IconButton, TableSkeleton } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { EditValue } from "./EditValue.tsx";
import {
  describeEdit,
  EDIT_ACTION_LABEL,
  type EditAction,
  editsUrl,
  type FeatureEdit,
  type FeatureEditsPage,
  RESTORE_BLOCK_REASON,
  type RestoreResult,
  restoredMessage,
} from "./edits.ts";
import { RestoreDialog } from "./RestoreDialog.tsx";
import { Card } from "./shared.tsx";
import { isRegisteredTable } from "./tableEditing.ts";

export const ACTION_TONE: Record<EditAction, "green" | "blue" | "red"> = {
  insert: "green",
  update: "blue",
  delete: "red",
};

export function EditHistory({
  layer,
  onRestored,
}: {
  layer: Pick<Layer, "id" | "canEdit" | "mode" | "kind" | "sourceType">;
  onRestored?: ((result: RestoreResult) => void) | undefined;
}) {
  const registered = isRegisteredTable(layer);
  const [restoring, setRestoring] = useState<FeatureEdit | null>(null);
  const { mutate: reload } = useSWRConfig();
  const { data, error, size, setSize, isLoading, isValidating, mutate } =
    useSWRInfinite<FeatureEditsPage>(
      (index, previous: FeatureEditsPage | null) => {
        if (index === 0) return editsUrl(layer.id);
        if (!previous?.next) return null;
        return editsUrl(layer.id, previous.next);
      },
      // The first page is asked for again when the card opens: edits are made elsewhere.
      { revalidateOnFocus: false },
    );

  const edits = data?.flatMap((page) => page.edits) ?? [];
  const last = data?.[data.length - 1];
  const loadingMore = isValidating && data !== undefined && size > data.length;

  // Most registered tables are never edited here; one that was keeps its history when locked.
  if (registered && edits.length === 0 && !error) return null;

  return (
    <Card
      title="Edit history"
      description="Every saved change to this layer's features, newest first."
      actions={
        data && (
          <Button variant="ghost" onClick={() => void mutate()} disabled={isValidating}>
            Refresh
          </Button>
        )
      }
    >
      {isLoading && !data ? (
        <TableSkeleton label="Loading edit history" columns={5} framed={false} />
      ) : error && !data ? (
        <Alert title="The edit history could not be loaded">{error.message}</Alert>
      ) : edits.length === 0 ? (
        <p className="text-sm text-neutral-600">No edits yet.</p>
      ) : (
        <>
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Feature edits</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                <th scope="col" className="w-8 py-2">
                  <span className="sr-only">Details</span>
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Time
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  User
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Action
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Feature
                </th>
                <th scope="col" className="py-2">
                  <span className="sr-only">Restore</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {edits.map((edit) => (
                <EditRow
                  key={edit.id}
                  edit={edit}
                  onRestore={
                    layer.canEdit && edit.restoreBlock === null
                      ? () => setRestoring(edit)
                      : undefined
                  }
                />
              ))}
            </tbody>
          </table>
          {error && <Alert>{error.message}</Alert>}
          {last?.next && (
            <div className="mt-3 flex justify-center">
              <Button busy={loadingMore} onClick={() => void setSize(size + 1)}>
                Load more
              </Button>
            </div>
          )}
        </>
      )}
      <RestoreDialog
        layerId={layer.id}
        registered={registered}
        edit={restoring}
        onClose={() => setRestoring(null)}
        onRestored={(result) => {
          toast.success(restoredMessage(result, layer.mode));
          void mutate();
          void reload(`/api/layers/${encodeURIComponent(layer.id)}`);
          onRestored?.(result);
        }}
      />
    </Card>
  );
}

function EditRow({ edit, onRestore }: { edit: FeatureEdit; onRestore: (() => void) | undefined }) {
  const [open, setOpen] = useState(false);
  const label = EDIT_ACTION_LABEL[edit.action] ?? edit.action;
  const detailsId = `edit-${edit.id}`;
  return (
    <Fragment>
      <tr aria-label={`${label} feature ${edit.featureId}`}>
        <td className="py-2 align-top">
          <IconButton
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            label={open ? "Hide changes" : "Show changes"}
            onClick={() => setOpen(!open)}
            className="p-0.5!"
          >
            {open ? (
              <LuChevronDown className="size-4" aria-hidden />
            ) : (
              <LuChevronRight className="size-4" aria-hidden />
            )}
          </IconButton>
        </td>
        <td className="py-2 pr-3 whitespace-nowrap text-neutral-700">
          <time dateTime={edit.createdAt}>{formatDateTime(edit.createdAt)}</time>
        </td>
        <td className="py-2 pr-3 text-neutral-900">
          {edit.user ? (
            <span title={edit.user.email}>{edit.user.name || edit.user.email}</span>
          ) : (
            <span className="text-neutral-500">Deleted user</span>
          )}
          {edit.key && (
            <span className="block text-xs text-neutral-500">
              with key “{edit.key.name}”
              {edit.key.prefix && (
                <>
                  {" "}
                  <span className="font-mono">{keyHint({ prefix: edit.key.prefix })}</span>
                </>
              )}
            </span>
          )}
        </td>
        <td className="py-2 pr-3">
          <Badge tone={ACTION_TONE[edit.action] ?? "gray"}>{label}</Badge>
        </td>
        <td className="py-2 pr-3 font-mono text-xs text-neutral-700">{edit.featureId}</td>
        <td className="py-1 text-right">
          {onRestore && (
            <Button variant="ghost" className="px-2! py-1!" onClick={onRestore}>
              Restore
            </Button>
          )}
        </td>
      </tr>
      {open && (
        <tr id={detailsId}>
          <td />
          <td colSpan={5} className="space-y-2 pb-3">
            <EditChanges edit={edit} />
            {edit.restoreBlock && (
              <p className="text-xs text-neutral-500">{RESTORE_BLOCK_REASON[edit.restoreBlock]}</p>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  );
}

export function EditChanges({
  edit,
  label = (name) => name,
}: {
  edit: FeatureEdit;
  /** How an attribute is named; as it is by default. */
  label?: (name: string) => string;
}) {
  const { attributes, geometryChanged } = describeEdit(edit);
  if (attributes.length === 0 && !geometryChanged) {
    return <p className="text-sm text-neutral-600">No values changed.</p>;
  }
  return (
    <div className="space-y-2 rounded-md bg-neutral-50 p-3 text-sm">
      {attributes.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          {attributes.map((change) => (
            <Fragment key={change.name}>
              <dt className="font-medium text-neutral-900">{label(change.name)}</dt>
              <dd className="break-words text-neutral-700">
                <EditValue value={change.before} /> → <EditValue value={change.after} />
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {geometryChanged && <p className="text-neutral-700">Geometry changed</p>}
    </div>
  );
}
