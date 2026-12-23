/**
 * Layer detail › Styles: the layer's styles as a row of tabs with the default
 * marked, and the editor of the open one, whose ⋯ menu holds the actions on it
 * (admins; D-062, D-151).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { LuCopy, LuPencil, LuPlus, LuStar, LuTrash2 } from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { Layer, Style } from "../api/types.ts";
import { cx, useStoreLayer } from "../layers/shared.tsx";
import { dataRange } from "../raster/raster.ts";
import {
  ActionsMenu,
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  type PageMenuItem,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { geometryFamily } from "./model.ts";
import { RasterStyleEditor } from "./RasterEditor.tsx";
import { StyleEditor } from "./StyleEditor.tsx";

/** A remote vector layer's source layers (D-095); undefined for every other layer. */
export function remoteSourceLayers(layer: Layer): string[] | undefined {
  if (layer.sourceType !== "remote" || layer.kind !== "vector") return undefined;
  return layer.remote?.options?.sourceLayers ?? [];
}

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

type StylesData = { styles: Style[] };

/** The default first, then by name, as the server lists them. */
function sortStyles(styles: Style[]): Style[] {
  return [...styles].sort((a, b) =>
    a.isDefault !== b.isDefault ? (a.isDefault ? -1 : 1) : a.name.localeCompare(b.name),
  );
}

type NameAction =
  { kind: "create" } | { kind: "duplicate"; style: Style } | { kind: "rename"; style: Style };

export function StylesTab({
  layer,
  canAdminister,
  styleId,
}: {
  layer: Layer;
  canAdminister: boolean;
  styleId?: string | undefined;
}) {
  const key = `/api/layers/${layer.id}/styles`;
  const base = `/layers/${layer.id}/styles`;
  const { data, error, isLoading, mutate } = useSWR<StylesData, ApiError>(key);
  const [, navigate] = useLocation();
  const storeLayer = useStoreLayer();
  const [dirty, setDirty] = useState(false);
  const [nameAction, setNameAction] = useState<NameAction | null>(null);
  const [toDelete, setToDelete] = useState<Style | null>(null);
  const [busy, setBusy] = useState(false);

  const onDirtyChange = useCallback((value: boolean) => setDirty(value), []);

  const storeStyle = useCallback(
    (style: Style) =>
      mutate(
        (current) =>
          current
            ? {
                styles: sortStyles(
                  current.styles.map((item) => (item.id === style.id ? style : item)),
                ),
              }
            : current,
        { revalidate: false },
      ),
    [mutate],
  );

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading styles" />
      </div>
    );
  }
  if (error || !data) {
    return (
      <Alert title="The styles could not be loaded">{error?.message ?? "No data received."}</Alert>
    );
  }

  const styles = data.styles;
  const selected = styleId
    ? styles.find((style) => style.id === styleId)
    : (styles.find((style) => style.isDefault) ?? styles[0]);

  async function makeDefault(style: Style) {
    setBusy(true);
    try {
      const result = await api<{ layer: Layer }>(`${key}/${style.id}/default`, { method: "POST" });
      await storeLayer(result.layer);
      await mutate(
        (current) =>
          current
            ? {
                styles: sortStyles(
                  current.styles.map((item) => ({ ...item, isDefault: item.id === style.id })),
                ),
              }
            : current,
        { revalidate: true },
      );
    } catch (caught) {
      toast.error(toMessage(caught), "The default style could not be changed");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!toDelete) return;
    setBusy(true);
    try {
      await api<void>(`${key}/${toDelete.id}`, { method: "DELETE" });
      const removedId = toDelete.id;
      await mutate(
        (current) =>
          current ? { styles: current.styles.filter((item) => item.id !== removedId) } : current,
        { revalidate: false },
      );
      setToDelete(null);
      navigate(base);
      toast.success(`“${toDelete.name}” was deleted.`);
    } catch (caught) {
      toast.error(toMessage(caught), "The style could not be deleted");
      setToDelete(null);
    } finally {
      setBusy(false);
    }
  }

  const lockedReason = dirty ? "Save or discard the changes to this style first." : undefined;

  const menu =
    canAdminister && selected ? (
      <ActionsMenu label="Style actions" items={styleActions(selected)} />
    ) : undefined;

  function styleActions(style: Style): PageMenuItem[] {
    return [
      {
        label: "Rename",
        icon: <LuPencil className="size-4" aria-hidden />,
        onSelect: () => setNameAction({ kind: "rename", style }),
      },
      {
        label: "Duplicate",
        icon: <LuCopy className="size-4" aria-hidden />,
        onSelect: () => setNameAction({ kind: "duplicate", style }),
        disabled: dirty,
        hint: lockedReason,
      },
      ...(style.isDefault
        ? []
        : [
            {
              label: "Make default",
              icon: <LuStar className="size-4" aria-hidden />,
              onSelect: () => void makeDefault(style),
              disabled: busy,
            },
          ]),
      {
        label: "Delete",
        icon: <LuTrash2 className="size-4" aria-hidden />,
        onSelect: () => setToDelete(style),
        danger: true,
        disabled: style.isDefault || dirty,
        hint: style.isDefault ? "Make another style the default first." : lockedReason,
      },
    ];
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <StyleTabs styles={styles} selectedId={selected?.id} base={base} />
        {canAdminister && (
          <Button
            className="shrink-0"
            onClick={() => setNameAction({ kind: "create" })}
            disabled={dirty}
            title={lockedReason}
            aria-label="New style"
          >
            <LuPlus className="size-4" aria-hidden />
            New
          </Button>
        )}
      </div>

      {!selected ? (
        <EmptyState
          title="Style not found"
          action={
            <Link href={base} className="text-sm text-link hover:underline">
              Show the default style
            </Link>
          }
        >
          It may have been deleted, or the link is wrong.
        </EmptyState>
      ) : (
        <section aria-labelledby="open-style">
          {/* The tab shows the name; the heading is for screen readers. */}
          <h2 id="open-style" className="sr-only">
            {selected.name}
          </h2>
          {layer.kind === "raster" ? (
            <RasterStyleEditor
              key={selected.id}
              layer={layer}
              style={selected}
              canAdminister={canAdminister}
              menu={menu}
              onSaved={(style) => void storeStyle(style)}
              onDirtyChange={onDirtyChange}
              dem={dataRange(layer) ?? undefined}
            />
          ) : (
            <StyleEditor
              key={selected.id}
              layer={layer}
              style={selected}
              family={geometryFamily(layer.geometryType)}
              canAdminister={canAdminister}
              menu={menu}
              sourceLayers={remoteSourceLayers(layer)}
              onSaved={(style) => void storeStyle(style)}
              onDirtyChange={onDirtyChange}
            />
          )}
        </section>
      )}

      {nameAction && (
        <StyleNameDialog
          key={
            nameAction.kind === "create" ? "create" : `${nameAction.kind}-${nameAction.style.id}`
          }
          action={nameAction}
          stylesUrl={key}
          onClose={() => setNameAction(null)}
          onDone={async (style) => {
            setNameAction(null);
            if (nameAction.kind === "rename") {
              await storeStyle(style);
            } else {
              await mutate(
                (current) =>
                  current ? { styles: sortStyles([...current.styles, style]) } : current,
                { revalidate: false },
              );
              navigate(`${base}/${style.id}`);
            }
          }}
        />
      )}

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && !busy && setToDelete(null)}
        title={`Delete the style “${toDelete?.name ?? ""}”?`}
        confirmLabel="Delete style"
        tone="danger"
        busy={busy}
        onConfirm={() => void remove()}
      >
        <p>The style is removed. Clients asking for it by id get a 404.</p>
        {(toDelete?.usedBy ?? 0) > 0 && (
          <p className="mt-2">
            {toDelete?.usedBy === 1
              ? "1 map uses this style. It switches to the layer's default style."
              : `${toDelete?.usedBy} maps use this style. They switch to the layer's default style.`}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

/**
 * The layer's styles as a row of tabs, each a link with its own URL. They are
 * chips, unlike the underlined page tabs above, and the row scrolls sideways.
 */
function StyleTabs({
  styles,
  selectedId,
  base,
}: {
  styles: Style[];
  selectedId: string | undefined;
  base: string;
}) {
  const list = useRef<HTMLUListElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when another style is opened
  useEffect(() => {
    const row = list.current;
    const tab = row?.querySelector<HTMLElement>("[aria-current]")?.parentElement;
    if (!row || !tab) return;
    // Only the row scrolls, never the page.
    const left = tab.offsetLeft - row.offsetLeft;
    if (left < row.scrollLeft) row.scrollLeft = left;
    else if (left + tab.offsetWidth > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = left + tab.offsetWidth - row.clientWidth;
    }
  }, [selectedId]);
  return (
    <nav aria-label="Styles" className="min-w-0">
      <ul
        ref={list}
        aria-label="Styles of this layer"
        className="flex gap-1.5 overflow-x-auto p-0.5 [scrollbar-width:thin]"
      >
        {styles.map((style) => {
          const current = style.id === selectedId;
          return (
            <li key={style.id} className="shrink-0">
              <Link
                href={`${base}/${style.id}`}
                title={style.name}
                aria-current={current ? "page" : undefined}
                className={cx(
                  "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium",
                  "focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary-600",
                  current
                    ? "border-primary-600 bg-primary-50 text-primary-800"
                    : "border-neutral-200 bg-surface text-neutral-700 hover:bg-neutral-100 hover:text-neutral-900",
                )}
              >
                <span className="max-w-48 truncate">{style.name}</span>
                {style.isDefault && (
                  <>
                    <LuStar className="size-3.5 shrink-0 fill-current" aria-hidden />
                    <span className="sr-only"> (default)</span>
                  </>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function StyleNameDialog({
  action,
  stylesUrl,
  onClose,
  onDone,
}: {
  action: NameAction;
  stylesUrl: string;
  onClose: () => void;
  onDone: (style: Style) => Promise<void>;
}) {
  const initial =
    action.kind === "create"
      ? ""
      : action.kind === "rename"
        ? action.style.name
        : `${action.style.name} (copy)`.slice(0, 100);
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) return setError("Enter a name.");
    if (trimmed.length > 100) return setError("Names are at most 100 characters.");
    setBusy(true);
    setError(undefined);
    try {
      const result =
        action.kind === "rename"
          ? await api<{ style: Style }>(`${stylesUrl}/${action.style.id}`, {
              method: "PATCH",
              body: { name: trimmed },
            })
          : await api<{ style: Style }>(stylesUrl, {
              method: "POST",
              body:
                action.kind === "duplicate"
                  ? { name: trimmed, copyFrom: action.style.id }
                  : { name: trimmed },
            });
      await onDone(result.style);
    } catch (caught) {
      setError(
        caught instanceof ApiError && caught.code === "style_name_taken"
          ? "This layer already has a style with that name."
          : toMessage(caught),
      );
      setBusy(false);
    }
  }

  const title =
    action.kind === "create"
      ? "New style"
      : action.kind === "rename"
        ? `Rename “${action.style.name}”`
        : `Duplicate “${action.style.name}”`;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={title}
      description={
        action.kind === "create"
          ? "It starts as the layer's starting style."
          : action.kind === "duplicate"
            ? "A copy of the saved style."
            : undefined
      }
      submitLabel={action.kind === "rename" ? "Rename" : "Create"}
      busy={busy}
      onSubmit={() => void submit()}
    >
      <TextField
        label="Style name"
        value={name}
        maxLength={100}
        autoFocus
        error={error}
        onChange={(event) => setName(event.target.value)}
      />
    </FormDialog>
  );
}
