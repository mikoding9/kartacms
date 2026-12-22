/**
 * Layer detail › Styles: the layer's styles with the default marked, the
 * actions on them (admins), and the editor of the chosen style (D-062).
 */
import { useCallback, useState } from "react";
import { LuCopy, LuPencil, LuPlus, LuStar, LuTrash2 } from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { Layer, Style } from "../api/types.ts";
import { Card, cx, useStoreLayer } from "../layers/shared.tsx";
import { dataRange } from "../raster/raster.ts";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Spinner,
  TextField,
  Tooltip,
} from "../ui/index.tsx";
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
  isAdmin,
  styleId,
}: {
  layer: Layer;
  isAdmin: boolean;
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
  const [actionError, setActionError] = useState<string | null>(null);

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
    setActionError(null);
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
      setActionError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!toDelete) return;
    setBusy(true);
    setActionError(null);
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
    } catch (caught) {
      setActionError(toMessage(caught));
      setToDelete(null);
    } finally {
      setBusy(false);
    }
  }

  const lockedReason = dirty ? "Save or discard the changes to this style first." : undefined;

  return (
    <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <Card
        title="Styles"
        className="self-start"
        actions={
          isAdmin ? (
            <Button
              onClick={() => setNameAction({ kind: "create" })}
              disabled={dirty}
              title={lockedReason}
              aria-label="New style"
            >
              <LuPlus className="size-4" aria-hidden />
              New
            </Button>
          ) : undefined
        }
      >
        <ul aria-label="Styles of this layer" className="-mx-2 space-y-0.5">
          {styles.map((style) => {
            const current = style.id === selected?.id;
            return (
              <li key={style.id}>
                <Link
                  href={`${base}/${style.id}`}
                  aria-current={current ? "page" : undefined}
                  className={cx(
                    "flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm",
                    "focus-visible:outline-2 focus-visible:outline-primary-600",
                    current
                      ? "bg-primary-50 font-medium text-primary-800"
                      : "text-neutral-800 hover:bg-neutral-100",
                  )}
                >
                  <span className="truncate">{style.name}</span>
                  {style.isDefault && <Badge tone="green">Default</Badge>}
                </Link>
              </li>
            );
          })}
        </ul>
      </Card>

      <div className="min-w-0 space-y-4">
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
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="truncate text-base font-semibold text-neutral-900">
                  {selected.name}
                </h2>
                {selected.isDefault && <Badge tone="green">Default</Badge>}
              </div>
              {isAdmin && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button onClick={() => setNameAction({ kind: "rename", style: selected })}>
                    <LuPencil className="size-4" aria-hidden />
                    Rename
                  </Button>
                  <Button
                    onClick={() => setNameAction({ kind: "duplicate", style: selected })}
                    disabled={dirty}
                    title={lockedReason ?? "A copy of the saved style"}
                  >
                    <LuCopy className="size-4" aria-hidden />
                    Duplicate
                  </Button>
                  {!selected.isDefault && (
                    <Button onClick={() => void makeDefault(selected)} busy={busy}>
                      {!busy && <LuStar className="size-4" aria-hidden />}
                      Make default
                    </Button>
                  )}
                  <Tooltip
                    label={
                      selected.isDefault
                        ? "The default style cannot be deleted. Make another style the default first."
                        : (lockedReason ?? "Delete")
                    }
                  >
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setActionError(null);
                        setToDelete(selected);
                      }}
                      disabled={selected.isDefault || dirty}
                      focusableWhenDisabled
                      aria-label={`Delete style ${selected.name}`}
                    >
                      <LuTrash2 className="size-4" aria-hidden />
                    </Button>
                  </Tooltip>
                </div>
              )}
            </div>
            {actionError && <Alert>{actionError}</Alert>}
            {layer.kind === "raster" ? (
              <RasterStyleEditor
                key={selected.id}
                layer={layer}
                style={selected}
                isAdmin={isAdmin}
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
                isAdmin={isAdmin}
                sourceLayers={remoteSourceLayers(layer)}
                onSaved={(style) => void storeStyle(style)}
                onDirtyChange={onDirtyChange}
              />
            )}
          </>
        )}
      </div>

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
