/**
 * Layer detail › Data: the form that edits, adds or deletes one feature (D-125,
 * D-129). One field per attribute by type, each of which can be set empty (SQL
 * null); the feature id is read only. The geometry is drawn on the map beside the
 * form (EditableMap) and handed in. Saving sends one request: only the attributes
 * that changed and the geometry if it did, with the feature's etag in `If-Match`.
 * The server's refusals show where they belong: a value on its field, a geometry,
 * scope or conflict above the buttons.
 */
import { useId, useState } from "react";
import { ApiError, api } from "../api/client.ts";
import type {
  Geometry,
  Item,
  ItemDeleteResult,
  ItemWriteResult,
  Layer,
  LayerAttribute,
} from "../api/types.ts";
import { fieldLabel } from "../fields/layerFields.ts";
import { Alert, Button, Checkbox, ConfirmDialog, Input, Select } from "../ui/index.tsx";
import { FieldName } from "./FieldName.tsx";
import { useFollowRename } from "./fieldChanges.ts";
import { displayAttributes } from "./fieldText.ts";
import {
  type Draft,
  type FieldDraft,
  type FieldInput,
  fieldInput,
  fieldValue,
  sameField,
  toDraft,
} from "./items.ts";
import { cx } from "./shared.tsx";

export type SavedAction = "insert" | "update" | "delete";

export interface SavedResult {
  action: SavedAction;
  revision: number;
  /** The feature as saved; null after a delete. */
  item: Item | null;
}

type FormError =
  { kind: "message"; title?: string; message: string } | { kind: "conflict"; current: Item | null };

const CONFLICT = "Someone changed this feature since you opened it.";

const itemsPath = (layerId: string) => `/api/layers/${encodeURIComponent(layerId)}/items`;
const itemPath = (layerId: string, id: string | number) =>
  `${itemsPath(layerId)}/${encodeURIComponent(String(id))}`;

export function FeatureForm({
  layer,
  featureId,
  item,
  geometry,
  geometryChanged,
  onSaved,
  onCancel,
  onLoadVersion,
}: {
  layer: Layer;
  /** The feature id column; read only. */
  featureId: string | null;
  /** The feature as loaded; null for a new one. */
  item: Item | null;
  /** The geometry as drawn now. */
  geometry: Geometry | null;
  geometryChanged: boolean;
  onSaved: (result: SavedResult) => void;
  onCancel: () => void;
  /** After a conflict: show the feature as it is now (the form is mounted again with it). */
  onLoadVersion: (item: Item) => void;
}) {
  const attributes = displayAttributes(layer, featureId);
  const editable = attributes.filter((attribute) => attribute.name !== featureId);
  // The form is mounted again for another item (its key), so the first values hold.
  const [initial, setInitial] = useState<Draft>(() => toDraft(editable, item?.properties ?? {}));
  const [draft, setDraft] = useState<Draft>(initial);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<FormError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // What is typed in a field stays with it when it is renamed (D-178).
  useFollowRename(layer, (from, to) => {
    const follow = <T,>({ [from]: value, ...rest }: Record<string, T>): Record<string, T> =>
      value === undefined ? rest : { ...rest, [to]: value };
    setInitial(follow);
    setDraft(follow);
    setFieldErrors(follow);
  });
  const isNew = item === null;
  const title = isNew ? "New feature" : `Feature ${item.id}`;

  const setField = (name: string, field: FieldDraft) => {
    setDraft((current) => ({ ...current, [name]: field }));
    setFieldErrors(({ [name]: _gone, ...rest }) => rest);
    setNotice(null);
  };

  /** Reads the server's refusal into the form. */
  const refuse = (cause: unknown) => {
    if (!(cause instanceof ApiError)) {
      setError({ kind: "message", message: "Something went wrong. Try again." });
      return;
    }
    const details = cause.details;
    switch (cause.code) {
      case "invalid_value": {
        const attribute = typeof details.attribute === "string" ? details.attribute : null;
        if (attribute && attributes.some((candidate) => candidate.name === attribute)) {
          setFieldErrors((current) => ({ ...current, [attribute]: cause.message }));
          setError(null);
          return;
        }
        setError({ kind: "message", message: cause.message });
        return;
      }
      case "invalid_geometry":
        setError({
          kind: "message",
          title: "The geometry was refused",
          message: typeof details.reason === "string" ? details.reason : cause.message,
        });
        return;
      case "edit_conflict":
        setError({ kind: "conflict", current: (details.current as Item | null) ?? null });
        return;
      default:
        setError({ kind: "message", message: cause.message });
    }
  };

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const properties: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    for (const attribute of editable) {
      const field = draft[attribute.name];
      if (!field || sameField(field, initial[attribute.name])) continue;
      const value = fieldValue(fieldLabel(layer, attribute.name), fieldInput(attribute), field);
      if (value.ok) properties[attribute.name] = value.value;
      else errors[attribute.name] = value.error;
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const changed = Object.keys(properties).length > 0;
    if (!isNew && !changed && !geometryChanged) {
      setNotice("No changes to save.");
      return;
    }
    setBusy(true);
    try {
      if (isNew) {
        const result = await api<ItemWriteResult>(itemsPath(layer.id), {
          method: "POST",
          body: { properties, geometry },
        });
        onSaved({ action: "insert", revision: result.revision, item: result.item });
      } else {
        const result = await api<ItemWriteResult>(itemPath(layer.id, item.id), {
          method: "PATCH",
          headers: { "If-Match": `"${item.etag}"` },
          body: {
            ...(changed ? { properties } : {}),
            ...(geometryChanged ? { geometry } : {}),
          },
        });
        onSaved({ action: "update", revision: result.revision, item: result.item });
      }
    } catch (cause) {
      refuse(cause);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!item) return;
    setDeleting(true);
    setError(null);
    try {
      const result = await api<ItemDeleteResult>(itemPath(layer.id, item.id), {
        method: "DELETE",
        headers: { "If-Match": `"${item.etag}"` },
      });
      setConfirmDelete(false);
      onSaved({ action: "delete", revision: result.revision, item: null });
    } catch (cause) {
      setConfirmDelete(false);
      refuse(cause);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <form aria-label={title} onSubmit={save} noValidate className="space-y-4">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-neutral-900">{title}</h3>
        {geometryChanged && <span className="text-xs text-neutral-500">Geometry changed</span>}
      </div>

      <div className="max-h-[26rem] space-y-3 overflow-y-auto pr-1">
        {attributes.map((attribute) =>
          attribute.name === featureId ? (
            <ReadOnlyId
              key={attribute.name}
              layer={layer}
              name={attribute.name}
              value={item?.id ?? null}
            />
          ) : (
            <AttributeField
              key={attribute.name}
              layer={layer}
              attribute={attribute}
              input={fieldInput(attribute)}
              field={draft[attribute.name] ?? { text: "", empty: true }}
              error={fieldErrors[attribute.name]}
              onChange={(field) => setField(attribute.name, field)}
            />
          ),
        )}
        {editable.length === 0 && (
          <p className="text-sm text-neutral-500">No attributes to edit.</p>
        )}
      </div>

      {error?.kind === "message" && (
        <Alert {...(error.title ? { title: error.title } : {})}>{error.message}</Alert>
      )}
      {error?.kind === "conflict" && (
        <Alert tone="warning" title={CONFLICT}>
          {error.current ? (
            <div className="space-y-2">
              <p>Load their version, then make your change again.</p>
              <Button onClick={() => error.current && onLoadVersion(error.current)}>
                Load their version
              </Button>
            </div>
          ) : (
            <p>It was deleted, or it is no longer in the rows you can edit.</p>
          )}
        </Alert>
      )}
      {notice && (
        <p role="status" className="text-sm text-neutral-600">
          {notice}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" busy={busy}>
          Save
        </Button>
        <Button onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        {!isNew && (
          <Button
            variant="ghost"
            className="ml-auto text-red-700"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            Delete feature
          </Button>
        )}
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this feature?"
        confirmLabel="Delete feature"
        tone="danger"
        busy={deleting}
        onConfirm={() => void remove()}
      >
        Feature {item?.id} is removed from the layer. Whoever manages the layer can bring it back
        from the edit history.
      </ConfirmDialog>
    </form>
  );
}

function ReadOnlyId({
  layer,
  name,
  value,
}: {
  layer: Layer;
  name: string;
  value: string | number | null;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        <FieldName name={name} label={fieldLabel(layer, name)} />{" "}
        <span className="font-normal text-neutral-500">(feature id)</span>
      </label>
      <Input
        id={id}
        readOnly
        value={value === null ? "" : String(value)}
        placeholder="Set when saved"
        className="border-neutral-200 bg-neutral-50 font-mono text-neutral-700"
      />
    </div>
  );
}

const INPUT_TYPE: Record<Exclude<FieldInput, "boolean" | "json">, string> = {
  text: "text",
  integer: "number",
  number: "number",
  date: "date",
  timestamp: "datetime-local",
  timestamptz: "text",
};

function AttributeField({
  layer,
  attribute,
  input,
  field,
  error,
  onChange,
}: {
  layer: Layer;
  attribute: LayerAttribute;
  input: FieldInput;
  field: FieldDraft;
  error: string | undefined;
  onChange: (field: FieldDraft) => void;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  const helpId = `${id}-help`;
  const help = layer.fields?.find((item) => item.name === attribute.name)?.description;
  const describedBy = cx(help && helpId, error && errorId) || undefined;
  const shown = field.empty ? "" : field.text;
  const common = {
    id,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy,
  };
  // Typing a value ends the empty state; "Empty" sets it again.
  const type = (text: string) => onChange({ text, empty: false });

  let control: React.ReactNode;
  if (input === "boolean") {
    control = (
      <Select
        id={id}
        invalid={Boolean(error)}
        aria-describedby={describedBy}
        value={field.empty ? "" : field.text}
        onValueChange={(next) => onChange({ text: next, empty: next === "" })}
        options={[
          { value: "", label: "Empty" },
          { value: "true", label: "true" },
          { value: "false", label: "false" },
        ]}
      />
    );
  } else if (input === "json") {
    control = (
      <Input
        {...common}
        render={<textarea rows={2} />}
        className="font-mono"
        value={shown}
        placeholder={field.empty ? "Empty" : undefined}
        onChange={(event) => type(event.target.value)}
      />
    );
  } else {
    // Not NumberField: feature values keep their exact text (bigint, numeric).
    control = (
      <Input
        {...common}
        type={INPUT_TYPE[input]}
        step={
          input === "integer"
            ? 1
            : input === "number"
              ? "any"
              : input === "timestamp"
                ? 1
                : undefined
        }
        value={shown}
        placeholder={
          field.empty ? "Empty" : input === "timestamptz" ? "2026-01-31T09:30:00+00:00" : undefined
        }
        onChange={(event) => type(event.target.value)}
      />
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium text-neutral-800">
          <FieldName name={attribute.name} label={fieldLabel(layer, attribute.name)} />{" "}
          <span className="font-normal text-neutral-500">{attribute.type}</span>
        </label>
        {input !== "boolean" && (
          <Checkbox
            label="Empty"
            aria-label={`${fieldLabel(layer, attribute.name)} is empty`}
            checked={field.empty}
            onCheckedChange={(checked) => onChange({ text: field.text, empty: checked })}
            className="items-center gap-1 text-xs text-neutral-600"
          />
        )}
      </div>
      {control}
      {help && (
        <p id={helpId} className="text-xs text-neutral-500">
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
