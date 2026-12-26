/**
 * Assets › Basemaps (/assets/basemaps, D-070, D-141, D-198): a card with a picture per
 * basemap, the default first. Admins add and edit them (with a preview that also checks the
 * URL, and whose view becomes the picture), make one the default and delete the others. A
 * key in a URL is public, and the form says so.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { LuCheck, LuEye, LuPencil, LuPlus, LuStar, LuTrash2 } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type { Basemap, BasemapCheck, BasemapInput } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { BasemapPicture, basemapPicture } from "../basemaps/BasemapPicture.tsx";
import { SelectField } from "../layers/shared.tsx";
import { captureMap, uploadThumbnail } from "../map/thumbnail.ts";
import { isMapsList } from "../maps/list.ts";
import { SearchBox } from "../ui/DataTable.tsx";
import {
  ActionsMenu,
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  PageHeader,
  type PageMenuItem,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";

const BasemapPreview = lazy(() => import("../basemaps/BasemapPreview.tsx"));

const LIST = "/api/basemaps";

/** With more basemaps than this, there is a search box. */
const SEARCH_AFTER = 8;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const TYPE_LABEL: Record<Basemap["type"], string> = {
  vector_style: "Vector style",
  raster_tiles: "Raster tiles",
};

/** A long URL shortened for the table: the host and the start of the path. */
export function shortUrl(url: string, max = 48): string {
  let text = url;
  try {
    const parsed = new URL(url);
    text = `${parsed.host}${decodeURI(parsed.pathname)}${parsed.search ? "?…" : ""}`;
  } catch {
    // Not a URL: show it as it is.
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A URL with a query string may carry a provider key (D-070). */
export const hasQuery = (url: string) => /\?./.test(url);

const usedByText = (count: number) =>
  count === 0 ? "no maps" : count === 1 ? "1 map" : `${count} maps`;

export function BasemapsPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const { mutate: globalMutate } = useSWRConfig();
  const { data, error, mutate } = useSWR<{ basemaps: Basemap[] }, ApiError>(LIST);
  const [editing, setEditing] = useState<Basemap | "new" | null>(null);
  const [toDelete, setToDelete] = useState<Basemap | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  if (!canAdminister) {
    return (
      <div>
        <PageHeader title="Basemaps" />
        <Alert tone="info">Only administrators manage basemaps.</Alert>
      </div>
    );
  }

  /** The maps list shows basemap names, so it is refreshed with every change. */
  const refresh = async () => {
    await mutate();
    void globalMutate(isMapsList);
  };

  async function makeDefault(basemap: Basemap) {
    setBusy(basemap.id);
    try {
      await api<{ basemap: Basemap }>(`${LIST}/${basemap.id}/default`, { method: "POST" });
      await refresh();
      toast.success(`${basemap.name} is now the default basemap.`);
    } catch (caught) {
      toast.error(toMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!toDelete) return;
    setBusy(toDelete.id);
    try {
      await api<void>(`${LIST}/${toDelete.id}`, { method: "DELETE" });
      await refresh();
      toast.success(`${toDelete.name} was deleted.`);
      setToDelete(null);
    } catch (caught) {
      toast.error(toMessage(caught));
      setToDelete(null);
    } finally {
      setBusy(null);
    }
  }

  const basemaps = data?.basemaps;
  const wanted = search.trim().toLowerCase();
  const shown = basemaps?.filter((basemap) =>
    `${basemap.name} ${basemap.url}`.toLowerCase().includes(wanted),
  );

  return (
    <div>
      <PageHeader
        title="Basemaps"
        description="The backgrounds maps and layer previews draw over. Maps without a basemap of their own use the default."
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <LuPlus className="size-4" aria-hidden />
            Add basemap
          </Button>
        }
      />
      {error && !data ? (
        <Alert title="The basemaps could not be loaded">{error.message}</Alert>
      ) : !basemaps || !shown ? (
        <Spinner label="Loading basemaps" />
      ) : basemaps.length === 0 ? (
        <EmptyState title="No basemaps">Add one so maps have a background.</EmptyState>
      ) : (
        <div className="space-y-4">
          {basemaps.length > SEARCH_AFTER && (
            <SearchBox
              value={search}
              label="Search basemaps"
              placeholder="Search name or URL"
              onChange={setSearch}
            />
          )}
          {shown.length === 0 && (
            <p className="text-sm text-neutral-500">No basemap matches “{search.trim()}”.</p>
          )}
          <ul
            aria-label="Basemaps"
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-5"
          >
            {shown.map((basemap) => (
              <BasemapCard
                key={basemap.id}
                basemap={basemap}
                busy={busy === basemap.id}
                onEdit={() => setEditing(basemap)}
                onMakeDefault={() => makeDefault(basemap)}
                onDelete={() => setToDelete(basemap)}
              />
            ))}
          </ul>
          <p className="text-xs text-neutral-500">
            Map data in the OpenFreeMap pictures: © OpenMapTiles, © OpenStreetMap contributors.
          </p>
        </div>
      )}
      {editing && (
        <BasemapDialog
          basemap={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onDone={async (saved) => {
            const created = editing === "new";
            setEditing(null);
            await refresh();
            toast.success(created ? `${saved.name} was added.` : `${saved.name} was saved.`);
          }}
        />
      )}
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && busy === null && setToDelete(null)}
        title={`Delete “${toDelete?.name ?? ""}”?`}
        confirmLabel="Delete basemap"
        tone="danger"
        busy={busy !== null && busy === toDelete?.id}
        onConfirm={remove}
      >
        {(toDelete?.usedBy ?? 0) > 0 ? (
          <p>
            {usedByText(toDelete?.usedBy ?? 0)} chose this basemap.{" "}
            {toDelete?.usedBy === 1 ? "It switches" : "They switch"} to the default basemap.
          </p>
        ) : (
          <p>No map chose this basemap. Layer previews that picked it switch to the default.</p>
        )}
      </ConfirmDialog>
    </div>
  );
}

function BasemapCard({
  basemap,
  busy,
  onEdit,
  onMakeDefault,
  onDelete,
}: {
  basemap: Basemap;
  busy: boolean;
  onEdit: () => void;
  onMakeDefault: () => void;
  onDelete: () => void;
}) {
  const items: PageMenuItem[] = [
    ...(basemap.isDefault
      ? []
      : [
          {
            label: "Make default",
            icon: <LuStar className="size-4" aria-hidden />,
            disabled: busy,
            onSelect: onMakeDefault,
          },
        ]),
    { label: "Edit", icon: <LuPencil className="size-4" aria-hidden />, onSelect: onEdit },
    {
      label: "Delete",
      danger: true,
      disabled: basemap.isDefault || busy,
      ...(basemap.isDefault && { hint: "Make another basemap the default first." }),
      icon: <LuTrash2 className="size-4" aria-hidden />,
      onSelect: onDelete,
    },
  ];
  return (
    <li
      aria-label={basemap.name}
      className="relative flex flex-col overflow-hidden rounded-lg border border-neutral-200 bg-surface shadow-xs transition hover:border-neutral-300 hover:shadow-md focus-within:ring-2 focus-within:ring-primary-600"
    >
      <BasemapPicture basemap={basemap} className="aspect-[16/10]" />
      <div className="absolute top-2 right-2 z-10">
        <ActionsMenu label={`Actions for ${basemap.name}`} items={items} />
      </div>
      <div className="flex flex-1 flex-col gap-1 p-4">
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={onEdit}
            className="min-w-0 text-left text-base font-semibold text-neutral-900 after:absolute after:inset-0 after:content-[''] focus-visible:outline-none"
          >
            {basemap.name}
          </button>
          {basemap.isDefault && <Badge tone="blue">Default</Badge>}
        </div>
        <p className="truncate font-mono text-xs text-neutral-500" title={basemap.url}>
          {shortUrl(basemap.url)}
        </p>
        <p className="mt-auto pt-2 text-xs text-neutral-600">
          {TYPE_LABEL[basemap.type]} · Used by {usedByText(basemap.usedBy ?? 0)}
        </p>
      </div>
    </li>
  );
}

/** How long Save waits for the preview before it goes on without a picture. */
const PICTURE_WAIT_MS = 8_000;

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; name?: string | undefined }
  | { kind: "failed"; message: string };

function BasemapDialog({
  basemap,
  onClose,
  onDone,
}: {
  basemap: Basemap | null;
  onClose: () => void;
  onDone: (basemap: Basemap) => Promise<void>;
}) {
  const [name, setName] = useState(basemap?.name ?? "");
  const [type, setType] = useState<Basemap["type"]>(basemap?.type ?? "vector_style");
  const [url, setUrl] = useState(basemap?.url ?? "");
  const [attribution, setAttribution] = useState(basemap?.attribution ?? "");
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ name?: string; url?: string; form?: string }>({});

  /** What the preview shows: the address in the form, or null until it is looked at. */
  const [shown, setShown] = useState<Pick<Basemap, "type" | "url"> | null>(
    basemap ? { type: basemap.type, url: basemap.url } : null,
  );
  const map = useRef<MapLibreMap | null>(null);
  const moved = useRef(false);
  const onMap = useCallback((next: MapLibreMap | null) => {
    map.current = next;
    moved.current = false;
  }, []);
  const onMoved = useCallback(() => {
    moved.current = true;
  }, []);

  const trimmedUrl = url.trim();
  const urlProblem =
    trimmedUrl === ""
      ? undefined
      : !/^https?:\/\//i.test(trimmedUrl)
        ? "Use an http or https URL."
        : trimmedUrl.length > 2000
          ? "At most 2,000 characters."
          : type === "raster_tiles" &&
              !(
                trimmedUrl.includes("{z}") &&
                trimmedUrl.includes("{x}") &&
                (trimmedUrl.includes("{y}") || trimmedUrl.includes("{-y}"))
              )
            ? "A tile URL needs {z}, {x} and {y} (or {-y})."
            : undefined;

  async function runCheck() {
    setCheck({ kind: "checking" });
    try {
      const result = await api<BasemapCheck>(`${LIST}/check`, {
        method: "POST",
        body: { type, url: trimmedUrl },
      });
      setCheck({ kind: "ok", name: result.name });
      setShown({ type, url: trimmedUrl });
      if (name.trim() === "" && result.name) setName(result.name);
      if (attribution.trim() === "" && result.attribution) setAttribution(result.attribution);
    } catch (caught) {
      setCheck({ kind: "failed", message: toMessage(caught) });
    }
  }

  /** The view in the preview, once it is drawn; null when it can't be. */
  async function takePicture(): Promise<Blob | null> {
    const until = Date.now() + PICTURE_WAIT_MS;
    // The preview may still be loading its code, its style or its tiles.
    while (!map.current?.loaded()) {
      if (Date.now() > until) return null;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return captureMap(map.current).catch(() => null);
  }

  async function submit() {
    const trimmedName = name.trim();
    const nextErrors: typeof errors = {};
    if (trimmedName === "") nextErrors.name = "Give the basemap a name.";
    else if (trimmedName.length > 100) nextErrors.name = "At most 100 characters.";
    if (trimmedUrl === "") nextErrors.url = "Enter the URL.";
    else if (urlProblem) nextErrors.url = urlProblem;
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const input: BasemapInput = {
      name: trimmedName,
      type,
      url: trimmedUrl,
      attribution: attribution.trim() === "" ? null : attribution.trim(),
    };
    setBusy(true);
    try {
      let body: Partial<BasemapInput> = input;
      if (basemap) {
        // Only what changed.
        body = Object.fromEntries(
          Object.entries(input).filter(([key, value]) => basemap[key as keyof Basemap] !== value),
        );
      }
      let saved = basemap;
      if (!saved) {
        saved = (await api<{ basemap: Basemap }>(LIST, { method: "POST", body })).basemap;
      } else if (Object.keys(body).length > 0) {
        const path = `${LIST}/${saved.id}`;
        saved = (await api<{ basemap: Basemap }>(path, { method: "PATCH", body })).basemap;
      }
      // The basemap is saved from here on: a picture that fails is only a missing picture.
      if (moved.current || !basemapPicture(saved)) {
        if (!shown) setShown({ type, url: trimmedUrl });
        const picture = await takePicture();
        if (picture) {
          await uploadThumbnail({ kind: "basemap", id: saved.id }, picture).catch(() => null);
        }
      }
      await onDone(saved);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "basemap_name_taken")
        setErrors({ name: caught.message || "Another basemap has this name." });
      else if (
        caught instanceof ApiError &&
        (caught.code === "basemap_unreachable" || caught.code === "invalid_basemap")
      )
        setErrors({ url: caught.message });
      else setErrors({ form: toMessage(caught) });
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={basemap ? `Edit ${basemap.name}` : "Add basemap"}
      wide
      description="Saving checks the URL first, as Preview does."
      submitLabel={basemap ? "Save" : "Add basemap"}
      busy={busy}
      onSubmit={submit}
    >
      <div className="grid gap-5 md:grid-cols-2">
        <div className="space-y-4">
          <TextField
            label="Name"
            value={name}
            maxLength={100}
            error={errors.name}
            onChange={(event) => setName(event.target.value)}
          />
          <SelectField
            label="Type"
            value={type}
            options={[
              { value: "vector_style", label: "Vector style (a MapLibre style.json URL)" },
              { value: "raster_tiles", label: "Raster tiles (a {z}/{x}/{y} tile URL)" },
            ]}
            onChange={(event) => {
              setType(event.target.value as Basemap["type"]);
              setCheck({ kind: "idle" });
              setShown(null);
            }}
          />
          <div className="space-y-2">
            <TextField
              label="URL"
              value={url}
              spellCheck={false}
              inputMode="url"
              error={errors.url ?? urlProblem}
              placeholder={
                type === "vector_style"
                  ? "https://example.org/styles/streets/style.json"
                  : "https://tiles.example.org/{z}/{x}/{y}.png"
              }
              onChange={(event) => {
                setUrl(event.target.value);
                setCheck({ kind: "idle" });
                setShown(null);
              }}
            />
            {hasQuery(trimmedUrl) && (
              <Alert tone="info" title="A key in this URL is public">
                If the query string holds a provider key, it reaches the browser of everyone who
                views a map with this basemap, as it must for the browser to fetch tiles. Limit the
                key at the provider, for example to your site's address (referrer).
              </Alert>
            )}
          </div>
          <TextField
            label="Attribution"
            value={attribution}
            description="Shown on maps, e.g. © OpenStreetMap contributors. A vector style usually brings its own."
            onChange={(event) => setAttribution(event.target.value)}
          />
          {errors.form && <Alert>{errors.form}</Alert>}
        </div>
        <div className="space-y-2">
          <div className="relative flex aspect-[16/10] items-center justify-center overflow-hidden rounded-md border border-neutral-200 bg-neutral-100">
            {shown ? (
              <Suspense fallback={<Spinner label="Loading the preview" />}>
                <BasemapPreview {...shown} onMap={onMap} onMoved={onMoved} />
              </Suspense>
            ) : (
              <Button
                busy={check.kind === "checking"}
                disabled={trimmedUrl === "" || urlProblem !== undefined}
                onClick={runCheck}
              >
                {check.kind !== "checking" && <LuEye className="size-4" aria-hidden />}
                Preview
              </Button>
            )}
          </div>
          {check.kind === "ok" && (
            <p role="status" className="flex items-center gap-1 text-xs text-green-700">
              <LuCheck className="size-4" aria-hidden />
              {check.name ? `Reachable: “${check.name}”.` : "Reachable."}
            </p>
          )}
          {check.kind === "failed" && (
            <p role="alert" className="text-xs text-red-600">
              {check.message}
            </p>
          )}
          <p className="text-xs text-neutral-500">
            Saving takes the basemap's picture from here. Move the map if it covers another part of
            the world.
          </p>
        </div>
      </div>
    </FormDialog>
  );
}
