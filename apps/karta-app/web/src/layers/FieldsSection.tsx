/**
 * Layer detail › Overview › Fields (managers, layers from a table or an upload;
 * D-158, D-159): what each attribute is called, its order, whether popups show it
 * and how its values look, with a live popup of a real feature beside the list.
 * Presentation only: nothing here changes tiles, the API or exports, and the
 * section says so. The model is in fieldsDraft.ts.
 *
 * One line per attribute; the rest opens under it. Long lists scroll in place and
 * can be searched. Everything is saved at once.
 */
import {
  type FormEvent,
  memo,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuChevronDown,
  LuGripVertical,
  LuRotateCcw,
  LuSearch,
} from "react-icons/lu";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import type { ItemPage, Layer, LayerUpdate } from "../api/types.ts";
import { type FieldKind, formatField } from "../fields/format.ts";
import { popupContent, popupHeading } from "../fields/popup.ts";
import {
  Alert,
  Button,
  Checkbox,
  CollapsibleParts,
  IconButton,
  Input,
  NumberField,
  Spinner,
  TextArea,
  TextField,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useReorder } from "../ui/useReorder.ts";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import {
  type DateStyle,
  defaultRows,
  type FieldRow,
  isDateKind,
  moveRow,
  reconcile,
  toFields,
  toRows,
  toViews,
} from "./fieldsDraft.ts";
import { Card, cx, SelectField, useStoreLayer } from "./shared.tsx";

/** Lists longer than this get a search box. */
const SEARCH_AFTER = 12;
/** How many features the preview can step through. */
const SAMPLES = 20;

const KIND_TEXT: Record<FieldKind, string> = {
  text: "Text",
  number: "Number",
  boolean: "Yes or no",
  date: "Date",
  timestamp: "Date and time",
  timestamptz: "Date and time",
  uuid: "Unique id",
  other: "Other",
};

const nameOf = (row: FieldRow) => row.label.trim() || row.name;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function FieldsSection({ layer }: { layer: Layer }) {
  const storeLayer = useStoreLayer();
  // Null: nothing edited, so the section follows the layer.
  const [draft, setDraft] = useState<FieldRow[] | null>(null);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; attribute?: string } | null>(null);

  const saved = useMemo(() => toRows(layer), [layer]);
  const rows = useMemo(() => (draft ? reconcile(draft, layer) : saved), [draft, layer, saved]);
  // A title attribute that is gone counts as none, as in the popup itself.
  const known = (name: string | null | undefined) =>
    name && rows.some((row) => row.name === name) ? name : "";
  const savedTitle = known(layer.popupTitle);
  const title = titleDraft === null ? savedTitle : known(titleDraft);

  const fields = toFields(rows, layer);
  // Only what changed is sent, so that one admin's title does not undo another's labels.
  const changes: LayerUpdate = {
    ...(!same(fields, toFields(saved, layer)) && { fields }),
    ...(title !== savedTitle && { popupTitle: title || null }),
  };
  const dirty = Object.keys(changes).length > 0;
  const isDefault = fields.length === 0 && title === "";
  const guard = useUnsavedChangesGuard(
    dirty,
    "The field settings have unsaved changes. They are lost if you leave.",
  );

  // Rows are memoised: with 60 of them, typing in one must not draw the others.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [change] = useState(() => (name: string, update: Partial<FieldRow>) => {
    setError(null);
    setDraft(rowsRef.current.map((row) => (row.name === name ? { ...row, ...update } : row)));
  });
  const [toggleOpen] = useState(() => (name: string, next: boolean) => {
    setOpen((current) => {
      const names = new Set(current);
      if (next) names.add(name);
      else names.delete(name);
      return names;
    });
  });

  const text = query.trim().toLowerCase();
  const shown = text
    ? rows.filter((row) => `${row.name}\n${row.label}`.toLowerCase().includes(text))
    : rows;
  const reorder = useReorder<HTMLOListElement>({
    ids: rows.map((row) => row.name),
    titleOf: (name) => {
      const row = rows.find((item) => item.name === name);
      return row ? nameOf(row) : name;
    },
    onMove: (name, to) => {
      setError(null);
      setDraft(moveRow(rows, name, to));
    },
  });
  const reorderRef = useRef(reorder);
  reorderRef.current = reorder;

  const inPopup = rows.filter((row) => row.popup).length;
  const setAll = (popup: boolean) => setDraft(rows.map((row) => ({ ...row, popup })));

  function discard() {
    setDraft(null);
    setTitleDraft(null);
    setError(null);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`, {
        method: "PATCH",
        body: changes,
      });
      await storeLayer(result.layer);
      // What was typed while saving stays, unsaved.
      setDraft((current) => (current === draft ? null : current));
      setTitleDraft((current) => (current === titleDraft ? null : current));
      toast.success("Saved.");
    } catch (caught) {
      const code = caught instanceof ApiError ? caught.code : "";
      if (caught instanceof ApiError && code === "invalid_fields") {
        const attribute = caught.details.attribute;
        if (typeof attribute === "string" && rows.some((row) => row.name === attribute)) {
          // Bring the row into the list, with everything it holds.
          setQuery("");
          toggleOpen(attribute, true);
          setError({ message: caught.message, attribute });
        } else setError({ message: caught.message });
      } else if (caught instanceof ApiError && code === "invalid_popup_title") {
        setError({ message: caught.message });
      } else {
        toast.error(
          caught instanceof ApiError ? caught.message : "Something went wrong. Try again.",
          "The field settings could not be saved",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  const description =
    "Give attributes readable names and choose what a popup shows. Hidden fields are still in the tiles, the API and exports.";
  if (rows.length === 0) {
    return (
      <Card title="Fields" description={description}>
        <p className="text-sm text-neutral-500">No attributes besides the geometry.</p>
      </Card>
    );
  }

  return (
    <Card title="Fields" description={description}>
      <form noValidate onSubmit={save}>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-neutral-600">
              {rows.length > SEARCH_AFTER && (
                <div className="relative min-w-48 flex-1">
                  <LuSearch
                    className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-neutral-400"
                    aria-hidden
                  />
                  <Input
                    type="search"
                    aria-label="Find a field"
                    placeholder="Find a field"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    // Enter would save the form.
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.preventDefault();
                    }}
                    className="pl-8!"
                  />
                </div>
              )}
              <p>
                {inPopup} of {rows.length} in the popup
              </p>
              <div className="flex gap-1">
                <Button
                  variant="ghost"
                  className="px-2 py-1 text-xs"
                  disabled={inPopup === rows.length}
                  onClick={() => setAll(true)}
                >
                  Show all
                </Button>
                <Button
                  variant="ghost"
                  className="px-2 py-1 text-xs"
                  disabled={inPopup === 0}
                  onClick={() => setAll(false)}
                >
                  Hide all
                </Button>
              </div>
            </div>
            <p id="fields-order-help" className="text-xs text-neutral-500">
              {text
                ? "Clear the search to change the order."
                : "Drag a row by its handle to change the order, or press Alt+Up or Alt+Down on the handle."}
            </p>
            {shown.length === 0 ? (
              <p className="rounded-md border border-dashed border-neutral-300 p-4 text-center text-sm text-neutral-600">
                No field matches “{query.trim()}”.
              </p>
            ) : (
              <ol
                ref={reorder.listRef}
                aria-label="Fields, in order"
                className="max-h-[36rem] divide-y divide-neutral-100 overflow-y-auto rounded-md border border-neutral-200"
              >
                {shown.map((row) => {
                  const index = rows.indexOf(row);
                  return (
                    <Row
                      key={row.name}
                      row={row}
                      index={index}
                      isLast={index === rows.length - 1}
                      canMove={!text}
                      open={open.has(row.name)}
                      error={error?.attribute === row.name ? error.message : undefined}
                      draggable={reorder.isArmed(row.name)}
                      dragging={reorder.isDragging(row.name)}
                      dropTarget={reorder.isDropTarget(row.name)}
                      reorder={reorderRef}
                      onChange={change}
                      onOpen={toggleOpen}
                    />
                  );
                })}
              </ol>
            )}
            <p aria-live="polite" className="sr-only">
              {reorder.announcement}
            </p>
          </div>
          <div className="min-w-0 space-y-4 lg:sticky lg:top-4 lg:self-start">
            <SelectField
              label="Popup title"
              description="Its value heads the popup, with the layer's title under it."
              value={title}
              options={[
                { value: "", label: `Layer title (${layer.title})` },
                ...rows.map((row) => ({
                  value: row.name,
                  label: nameOf(row) === row.name ? row.name : `${nameOf(row)} (${row.name})`,
                })),
              ]}
              onChange={(event) => {
                setError(null);
                setTitleDraft(event.target.value);
              }}
            />
            <PopupPreview layer={layer} rows={rows} title={title || null} />
          </div>
        </div>
        {error && !error.attribute && (
          <div className="mt-4">
            <Alert>{error.message}</Alert>
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="ghost"
            className="mr-auto"
            disabled={isDefault || busy}
            onClick={() => {
              setError(null);
              setDraft(defaultRows(layer));
              setTitleDraft("");
            }}
          >
            <LuRotateCcw className="size-4" aria-hidden />
            Reset to defaults
          </Button>
          {dirty && (
            <Button disabled={busy} onClick={discard}>
              Discard changes
            </Button>
          )}
          <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
            Save
          </Button>
        </div>
      </form>
      {guard.dialog}
    </Card>
  );
}

const Row = memo(function Row({
  row,
  index,
  isLast,
  canMove,
  open,
  error,
  draggable,
  dragging,
  dropTarget,
  reorder,
  onChange,
  onOpen,
}: {
  row: FieldRow;
  index: number;
  isLast: boolean;
  /** False while a search hides rows: a position among some rows means nothing. */
  canMove: boolean;
  open: boolean;
  error: string | undefined;
  draggable: boolean;
  dragging: boolean;
  dropTarget: boolean;
  /** In a ref, so that a change to one row does not draw the others. */
  reorder: RefObject<ReturnType<typeof useReorder<HTMLOListElement>>>;
  onChange: (name: string, update: Partial<FieldRow>) => void;
  onOpen: (name: string, open: boolean) => void;
}) {
  const shown = nameOf(row);
  const errorId = useId();
  const { name } = row;
  const customised =
    row.description.trim() !== "" ||
    row.decimals !== null ||
    row.thousands ||
    row.prefix !== "" ||
    row.suffix !== "" ||
    row.date !== "" ||
    row.display !== "";
  return (
    <li
      aria-label={shown}
      {...(canMove && { ...reorder.current.rowProps(name), draggable })}
      className={cx(
        "bg-surface px-2 py-1.5",
        dropTarget && "ring-2 ring-primary-500 ring-inset",
        dragging && "opacity-50",
      )}
    >
      <CollapsibleParts.Root open={open} onOpenChange={(next) => onOpen(name, next)}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <IconButton
            label={`Reorder ${shown}`}
            aria-describedby="fields-order-help"
            disabled={!canMove}
            {...reorder.current.handleProps(name)}
            className="cursor-grab p-1 text-neutral-400 hover:bg-transparent hover:text-neutral-700"
          >
            <LuGripVertical className="size-4" aria-hidden />
          </IconButton>
          <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
            <Input
              aria-label={`Label of ${name}`}
              placeholder={name}
              maxLength={100}
              value={row.label}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => onChange(name, { label: event.target.value })}
              className="min-w-0 flex-1 basis-32 py-1!"
            />
            <span
              className="w-2/5 min-w-0 shrink-0 truncate text-xs text-neutral-500"
              title={`${name} · ${row.type}`}
            >
              <span className="font-mono">{name}</span> · {KIND_TEXT[row.kind]}
            </span>
          </div>
          <div className="ml-auto flex items-center gap-0.5">
            <Checkbox
              label="In popup"
              aria-label={`${shown} in popup`}
              checked={row.popup}
              onCheckedChange={(popup) => onChange(name, { popup })}
              className="mr-2 whitespace-nowrap"
            />
            <IconButton
              className="p-1"
              label={`Move ${shown} up`}
              disabled={!canMove || index === 0}
              onClick={() => reorder.current.move(name, index - 1)}
            >
              <LuArrowUp className="size-4" aria-hidden />
            </IconButton>
            <IconButton
              className="p-1"
              label={`Move ${shown} down`}
              disabled={!canMove || isLast}
              onClick={() => reorder.current.move(name, index + 1)}
            >
              <LuArrowDown className="size-4" aria-hidden />
            </IconButton>
            <CollapsibleParts.Trigger
              render={
                <IconButton
                  label={`More settings for ${shown}${customised ? " (some are set)" : ""}`}
                  className="group relative p-1"
                />
              }
            >
              <LuChevronDown
                className="size-4 transition-transform group-data-[panel-open]:rotate-180"
                aria-hidden
              />
              {customised && (
                <span
                  aria-hidden
                  className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary-600"
                />
              )}
            </CollapsibleParts.Trigger>
          </div>
        </div>
        {error && (
          <p id={errorId} role="alert" className="mt-1 pl-8 text-xs text-red-600">
            {error}
          </p>
        )}
        <CollapsibleParts.Panel className="mt-2 mb-1 space-y-3 pl-8">
          <TextArea
            label="Description"
            description="Explains the field in the catalogue and to people who edit features."
            rows={2}
            maxLength={500}
            value={row.description}
            onChange={(event) => onChange(name, { description: event.target.value })}
          />
          <FormatFields row={row} onChange={(update) => onChange(name, update)} />
          {index > 0 && canMove && (
            <Button className="px-2 py-1 text-xs" onClick={() => reorder.current.move(name, 0)}>
              Move to the top
            </Button>
          )}
        </CollapsibleParts.Panel>
      </CollapsibleParts.Root>
    </li>
  );
});

const DATE_STYLES: { value: DateStyle; label: string }[] = [
  { value: "short", label: "Short" },
  { value: "medium", label: "Medium" },
  { value: "long", label: "Long" },
  { value: "iso", label: "ISO" },
];

/** Each style with an example in the reader's own language. */
function dateOptions(kind: FieldKind) {
  const sample =
    kind === "date"
      ? "2026-03-31"
      : kind === "timestamp"
        ? "2026-03-31 14:30:00"
        : "2026-03-31T14:30:00Z";
  return [
    { value: "", label: "As stored" },
    ...DATE_STYLES.map(({ value, label }) => ({
      value,
      label: `${label}: ${formatField(sample, { name: "", kind, format: { date: value } }).text}`,
    })),
  ];
}

/** How values look: only what suits the attribute's type. */
function FormatFields({
  row,
  onChange,
}: {
  row: FieldRow;
  onChange: (update: Partial<FieldRow>) => void;
}) {
  const id = useId();
  if (row.kind === "number") {
    return (
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <label htmlFor={id} className="text-sm font-medium text-neutral-800">
              Decimals
            </label>
            <NumberField
              id={id}
              min={0}
              max={10}
              value={row.decimals}
              placeholder="As stored"
              // A half-typed value can be out of range; the preview needs one that is not.
              onValueChange={(next) =>
                onChange({
                  decimals: next === null ? null : Math.min(10, Math.max(0, Math.round(next))),
                })
              }
            />
          </div>
          <TextField
            label="Text before"
            placeholder="e.g. €"
            maxLength={20}
            value={row.prefix}
            onChange={(event) => onChange({ prefix: event.target.value })}
          />
          <TextField
            label="Text after"
            placeholder="e.g. ha"
            maxLength={20}
            value={row.suffix}
            onChange={(event) => onChange({ suffix: event.target.value })}
          />
        </div>
        <p className="text-xs text-neutral-500">
          Spaces count: start the text after with a space to keep it off the number.
        </p>
        <Checkbox
          label="Separate thousands"
          checked={row.thousands}
          onCheckedChange={(thousands) => onChange({ thousands })}
        />
      </div>
    );
  }
  if (isDateKind(row.kind)) {
    return (
      <SelectField
        label="Date format"
        className="max-w-sm"
        value={row.date}
        options={dateOptions(row.kind)}
        onChange={(event) => onChange({ date: event.target.value as FieldRow["date"] })}
      />
    );
  }
  if (row.kind === "text") {
    return (
      <SelectField
        label="Show as"
        className="max-w-sm"
        value={row.display}
        options={[
          { value: "", label: "Text" },
          { value: "link", label: "Link" },
          { value: "image", label: "Image" },
        ]}
        description={
          row.display === "link"
            ? "Web addresses (http or https) can be clicked. Anything else stays text."
            : row.display === "image"
              ? "Images (https addresses only) load in this preview, and when a popup or the feature panel opens. The image's server can see who looks."
              : undefined
        }
        onChange={(event) => onChange({ display: event.target.value as FieldRow["display"] })}
      />
    );
  }
  return null;
}

const filled = (properties: Record<string, unknown>) =>
  Object.values(properties).filter((value) => value !== null && value !== "").length;

/** The popup as readers will see it, for a real feature of the layer. */
function PopupPreview({
  layer,
  rows,
  title,
}: {
  layer: Layer;
  rows: FieldRow[];
  title: string | null;
}) {
  const { data, error } = useSWR<ItemPage, ApiError>(
    `/api/layers/${encodeURIComponent(layer.id)}/items?limit=${SAMPLES}`,
  );
  // The feature with the most values first: popups leave empty ones out.
  const samples = useMemo(
    () => (data?.rows ?? []).map((row) => row.properties).sort((a, b) => filled(b) - filled(a)),
    [data],
  );
  const [step, setStep] = useState(0);
  const properties = samples[step % Math.max(1, samples.length)];
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || !properties) return;
    const fields = toViews(rows);
    const heading = popupHeading(layer.title, title, properties, fields);
    element.replaceChildren(popupContent({ ...heading, properties, fields }));
  }, [properties, rows, title, layer.title]);

  return (
    <section aria-label="Popup preview" className="rounded-md bg-neutral-100 p-3">
      <div className="mb-2 flex min-h-7 items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-neutral-800">Preview</h3>
        {samples.length > 1 && (
          <Button
            variant="ghost"
            className="px-2 py-1 text-xs"
            onClick={() => setStep((current) => current + 1)}
          >
            Another feature
          </Button>
        )}
      </div>
      {error ? (
        <p className="text-sm text-neutral-600">The preview could not be loaded: {error.message}</p>
      ) : !data ? (
        <div className="flex justify-center py-6">
          <Spinner label="Loading a feature" />
        </div>
      ) : !properties ? (
        <p className="text-sm text-neutral-600">The layer has no features to show yet.</p>
      ) : (
        <div
          ref={ref}
          data-testid="popup-preview"
          className="max-w-80 rounded-md bg-surface p-3 text-neutral-900 shadow-md"
        />
      )}
    </section>
  );
}
