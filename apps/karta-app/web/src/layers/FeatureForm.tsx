/**
 * Layer detail › Data: the form that edits, adds or deletes one feature (D-125,
 * D-129). One field per attribute by type, each of which can be set empty (SQL
 * null); the feature id is read only. The geometry is drawn on the map beside the
 * form (EditableMap) and handed in. Saving sends one request: only the attributes
 * that changed and the geometry if it did, with the feature's etag in `If-Match`.
 * The fields' rules (D-180) are checked before a request: all of them for a new
 * feature, which starts with the defaults, and those of what changed for another.
 * The server's refusals show where they belong: a value on its field, a geometry,
 * scope or conflict above the buttons.
 * In a registered table (D-192) only what `layer.editing` allows: fields that can't be
 * changed are shown and never sent, and there is no Delete.
 * Photos and files (FilesEditor) stand under it and save on their own.
 */
import type { FieldRules } from "@karta/job-types/form-rules";
import { useEffect, useId, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type {
  Geometry,
  Item,
  ItemDeleteResult,
  ItemWriteResult,
  Layer,
  LayerAttribute,
} from "../api/types.ts";
import { fieldLabel, fieldViews } from "../fields/layerFields.ts";
import { MarkdownText } from "../fields/MarkdownText.tsx";
import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  Input,
  Select,
  Toggle,
  ToggleGroup,
} from "../ui/index.tsx";
import { FieldName } from "./FieldName.tsx";
import { useFollowRename } from "./fieldChanges.ts";
import { displayAttributes } from "./fieldText.ts";
import { choiceOptions, firstDraft, layerRules, ruleHint, valueProblems } from "./formRules.ts";
import {
  type Draft,
  type FieldDraft,
  type FieldInput,
  fieldInput,
  fieldValue,
  sameField,
  toFieldText,
} from "./items.ts";
import { cx } from "./shared.tsx";
import { shapeReadOnlyText } from "./tableEditing.ts";

export type SavedAction = "insert" | "update" | "delete";

export interface SavedResult {
  action: SavedAction;
  revision: number;
  /** Where attachments are on: which data the feature is of (D-186). */
  data?: string | undefined;
  /** The feature as saved; null after a delete. */
  item: Item | null;
}

type FormError =
  | { kind: "message"; tone?: "warning"; title?: string; message: string }
  | { kind: "conflict"; current: Item | null };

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
  files,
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
  /** Its photos and files (D-186): under the form and outside it, as Save isn't for them. */
  files?: React.ReactNode;
}) {
  const attributes = displayAttributes(layer, featureId);
  const fields = attributes.filter((attribute) => attribute.name !== featureId);
  const readOnly = new Set(layer.editing?.readOnlyFields);
  const editable = fields.filter((attribute) => !readOnly.has(attribute.name));
  const shapeNote = shapeReadOnlyText(layer);
  const { mutate } = useSWRConfig();
  // The form is mounted again for another item (its key), so the first values hold.
  const rules = layerRules(layer, featureId);
  const markdown = new Set(
    fieldViews(layer).flatMap(({ name, display }) => (display === "markdown" ? [name] : [])),
  );
  // The defaults this form opened with and shows, as the rules hold them.
  const [defaults] = useState(
    () => new Map([...rules].map(([name, own]) => [name, own.default] as const)),
  );
  const [initial, setInitial] = useState<Draft>(() =>
    firstDraft(fields, item ? item.properties : null, rules),
  );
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
  // A refused save puts the focus on the first field with a problem.
  const formRef = useRef<HTMLFormElement>(null);
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusals]);
  const isNew = item === null;
  const title = isNew ? "New feature" : `Feature ${item.id}`;

  const setField = (name: string, field: FieldDraft) => {
    setDraft((current) => ({ ...current, [name]: field }));
    setFieldErrors(({ [name]: _gone, ...rest }) => rest);
    setNotice(null);
  };

  // What the table allows changed under the open form: the layer says what is left.
  const reloadLayer = () => void mutate(`/api/layers/${encodeURIComponent(layer.id)}`);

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
          setRefusals((count) => count + 1);
          setError(null);
          return;
        }
        setError({ kind: "message", message: cause.message });
        return;
      }
      case "rules_broken": {
        const problems = Array.isArray(details.problems)
          ? (details.problems as { field: string; message: string }[])
          : [];
        const known = problems.filter(({ field }) => editable.some(({ name }) => name === field));
        const errors: Record<string, string> = {};
        for (const { field, message } of known) {
          errors[field] = errors[field] ? `${errors[field]} ${message}` : message;
        }
        setFieldErrors(errors);
        setRefusals((count) => count + 1);
        // A field this form doesn't have yet: its problem has no other place.
        if (known.length === 0 || known.length < problems.length) {
          setError({ kind: "message", message: cause.message });
        }
        return;
      }
      case "invalid_geometry":
        setError({
          kind: "message",
          title: "The geometry was refused",
          message: typeof details.reason === "string" ? details.reason : cause.message,
        });
        return;
      case "read_only_field": {
        const attribute = typeof details.attribute === "string" ? details.attribute : "";
        if (fields.some(({ name }) => name === attribute)) {
          setFieldErrors((current) => ({ ...current, [attribute]: cause.message }));
          setRefusals((count) => count + 1);
        } else {
          setError({
            kind: "message",
            title: "The shape can't be changed",
            message: cause.message,
          });
        }
        reloadLayer();
        return;
      }
      case "change_refused":
        setError({
          kind: "message",
          title: "The table refused the change",
          message: typeof details.reason === "string" ? details.reason : cause.message,
        });
        return;
      case "row_busy":
        setError({
          kind: "message",
          tone: "warning",
          title: "Another program is changing this feature",
          message: "Nothing was saved. Try again in a moment.",
        });
        return;
      case "not_editable":
        setError({
          kind: "message",
          title: "This feature can't be edited now",
          message: cause.message,
        });
        reloadLayer();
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
      if (!field) continue;
      const same = sameField(field, initial[attribute.name]);
      if (same && !isNew) continue;
      const value = fieldValue(fieldLabel(layer, attribute.name), fieldInput(attribute), field);
      if (!value.ok) {
        errors[attribute.name] = value.error;
        continue;
      }
      const problem = valueProblems(attribute, rules.get(attribute.name), value.value);
      if (problem) errors[attribute.name] = problem;
      if (!same) properties[attribute.name] = value.value;
      else if (!field.empty) {
        // An untouched default, whole: the field may show less of it (a moment's
        // fraction), and the rule may have changed since the form opened.
        properties[attribute.name] = defaults.get(attribute.name) ?? value.value;
      }
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setRefusals((count) => count + 1);
      return;
    }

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
        onSaved({
          action: "insert",
          revision: result.revision,
          item: result.item,
          data: result.data,
        });
      } else {
        const result = await api<ItemWriteResult>(itemPath(layer.id, item.id), {
          method: "PATCH",
          headers: { "If-Match": `"${item.etag}"` },
          body: {
            ...(changed ? { properties } : {}),
            ...(geometryChanged ? { geometry } : {}),
          },
        });
        onSaved({
          action: "update",
          revision: result.revision,
          item: result.item,
          data: result.data,
        });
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
    <>
      <form ref={formRef} aria-label={title} onSubmit={save} noValidate className="space-y-4">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-neutral-900">{title}</h3>
          {geometryChanged && <span className="text-xs text-neutral-500">Geometry changed</span>}
        </div>

        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] items-start gap-x-6 gap-y-3">
          {attributes.map((attribute) =>
            attribute.name === featureId ? (
              <ReadOnlyField
                key={attribute.name}
                layer={layer}
                name={attribute.name}
                note="feature id"
                value={item?.id == null ? "" : String(item.id)}
                placeholder="Set when saved"
              />
            ) : readOnly.has(attribute.name) ? (
              <ReadOnlyField
                key={attribute.name}
                layer={layer}
                name={attribute.name}
                note="read-only"
                value={toFieldText(fieldInput(attribute), item?.properties[attribute.name])}
                placeholder="Empty"
                error={fieldErrors[attribute.name]}
              />
            ) : (
              <AttributeField
                key={attribute.name}
                wide={markdown.has(attribute.name)}
                layer={layer}
                attribute={attribute}
                input={fieldInput(attribute)}
                rules={rules.get(attribute.name)}
                markdown={markdown.has(attribute.name)}
                refusals={refusals}
                was={initial[attribute.name]?.empty === false ? initial[attribute.name]?.text : ""}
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
        {shapeNote && <p className="text-xs text-neutral-500">{shapeNote}</p>}
        {editable.some((attribute) => rules.get(attribute.name)?.required) && (
          <p aria-hidden className="text-xs text-neutral-500">
            <span className="text-red-600">*</span> Required
          </p>
        )}

        {/* In sight while the map above is drawn on, with what went wrong (D-198). */}
        <div className="sticky bottom-0 -mx-4 space-y-3 border-t border-neutral-200 bg-surface px-4 py-3">
          {error?.kind === "message" && (
            <Alert tone={error.tone ?? "error"} {...(error.title ? { title: error.title } : {})}>
              {error.message}
            </Alert>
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
            {!isNew && layer.editing?.delete && (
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
      {files}
    </>
  );
}

/** The feature id, or a field the table keeps as it is: shown, reachable, never sent. */
function ReadOnlyField({
  layer,
  name,
  note,
  value,
  placeholder,
  error,
}: {
  layer: Layer;
  name: string;
  note: string;
  value: string;
  placeholder: string;
  error?: string | undefined;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  const multiline = value.length > 60 || value.includes("\n");
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        <FieldName name={name} label={fieldLabel(layer, name)} />{" "}
        <span className="font-normal text-neutral-500">({note})</span>
      </label>
      <Input
        id={id}
        readOnly
        render={multiline ? <textarea rows={2} /> : undefined}
        value={value}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="border-neutral-200 bg-neutral-50 font-mono text-neutral-700"
      />
      {error && (
        <p id={errorId} className="text-xs text-red-600">
          {error}
        </p>
      )}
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
  rules,
  markdown,
  wide,
  refusals,
  was = "",
  field,
  error,
  onChange,
}: {
  layer: Layer;
  attribute: LayerAttribute;
  input: FieldInput;
  rules: FieldRules | undefined;
  /** Shown as Markdown (D-189): written in a text box, with a preview. */
  markdown: boolean;
  /** Takes the form's whole width. */
  wide: boolean;
  /** Counts the refused saves: each shows the text box again when it has a problem. */
  refusals: number;
  /** The value when the form opened: it stays in a list it isn't part of. */
  was?: string | undefined;
  field: FieldDraft;
  error: string | undefined;
  onChange: (field: FieldDraft) => void;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  const helpId = `${id}-help`;
  const help = layer.fields?.find((item) => item.name === attribute.name)?.description;
  const hintId = `${id}-hint`;
  const hint = rules && ruleHint(attribute, rules);
  const listed = rules?.choices !== undefined;
  const required = rules?.required;
  const describedBy = cx(help && helpId, hint && hintId, error && errorId) || undefined;
  const shown = field.empty ? "" : field.text;
  const common = {
    id,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy,
    "aria-required": required,
  };
  // Typing a value ends the empty state; "Empty" sets it again.
  const type = (text: string) => onChange({ text, empty: false });

  let control: React.ReactNode;
  if (rules && listed) {
    control = (
      <Select
        id={id}
        invalid={Boolean(error)}
        aria-describedby={describedBy}
        aria-required={required}
        value={shown}
        onValueChange={(next) => onChange({ text: next, empty: next === "" })}
        options={choiceOptions(rules, was)}
      />
    );
  } else if (input === "boolean") {
    control = (
      <Select
        id={id}
        invalid={Boolean(error)}
        aria-describedby={describedBy}
        aria-required={required}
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
  } else if (markdown) {
    control = (
      <MarkdownInput
        {...common}
        label={fieldLabel(layer, attribute.name)}
        refusals={refusals}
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
    <div className={cx("flex flex-col gap-1", wide && "col-span-full")}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium text-neutral-800">
          <FieldName name={attribute.name} label={fieldLabel(layer, attribute.name)} />{" "}
          <span className="font-normal text-neutral-500">{attribute.type}</span>
          {required && (
            <span aria-hidden className="text-red-600">
              *
            </span>
          )}
        </label>
        {input !== "boolean" && !listed && (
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
      {hint && (
        <p id={hintId} className="text-xs text-neutral-500">
          {hint}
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

/** A text box for Markdown with Write and Preview; no rich editor (D-189). */
function MarkdownInput({
  label,
  refusals,
  value,
  ...textarea
}: Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value"> & {
  label: string;
  refusals: number;
  value: string;
}) {
  const [preview, setPreview] = useState(false);
  // A refused save goes to the first field with a problem, which must be there for it.
  const [seen, setSeen] = useState(refusals);
  if (seen !== refusals) {
    setSeen(refusals);
    if (textarea["aria-invalid"]) setPreview(false);
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <ToggleGroup
        aria-label={`${label}: write or preview`}
        value={[preview ? "preview" : "write"]}
        onValueChange={([next]) => {
          if (next) setPreview(next === "preview");
        }}
      >
        <Toggle value="write" className="py-0.5 text-xs">
          Write
        </Toggle>
        <Toggle value="preview" className="py-0.5 text-xs">
          Preview
        </Toggle>
      </ToggleGroup>
      {/* Kept while the preview shows, with its undo history. */}
      <Input
        {...(textarea as React.ComponentProps<typeof Input>)}
        render={<textarea rows={5} />}
        hidden={preview}
        className="field-sizing-content max-h-80 min-h-28 w-full resize-y"
        value={value}
      />
      {preview && (
        <section
          aria-label={`Preview of ${label}`}
          className="max-h-80 min-h-28 w-full overflow-y-auto rounded-md border border-neutral-200 p-3 text-sm text-neutral-900"
        >
          {value.trim() ? (
            <MarkdownText text={value} />
          ) : (
            <p className="text-neutral-500">Nothing to preview.</p>
          )}
        </section>
      )}
    </div>
  );
}
