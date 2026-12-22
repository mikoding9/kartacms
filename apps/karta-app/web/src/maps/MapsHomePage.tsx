/**
 * Home screen: the maps, most recently updated first. Admins see every map;
 * others their own maps and public maps (D-085). New map asks for a title and
 * opens the editor; a card the user may edit can be renamed and deleted, and
 * admins can duplicate any map.
 */
import { useState } from "react";
import { LuCopy, LuLayers, LuPencil, LuPlus, LuTrash2 } from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { KartaMap, Layer, MapSummary } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { formatDate } from "../layers/shared.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  PageHeader,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { canEditMap, mapOwnerId, mapOwnerName } from "./ownership.ts";

const LIST = "/api/maps";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const LINK_BUTTON =
  "inline-flex items-center gap-2 rounded-md bg-primary-600 px-3 py-1.5 text-sm font-medium text-on-primary " +
  "hover:bg-primary-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600";

type TitleAction = { kind: "create" } | { kind: "duplicate" | "rename"; map: MapSummary };

export function basemapLabel(map: MapSummary): string {
  if (map.noBasemap) return "No basemap";
  return map.basemapName ?? "Default basemap";
}

/**
 * "Public"; for a private map, what it is shared with: roles by name (D-133)
 * and the number of active keys, joined by " · "; null when neither.
 */
export function sharingLabel(map: Pick<MapSummary, "visibility" | "activeKeyCount" | "roles">) {
  if (map.visibility === "public") return "Public";
  const parts: string[] = [];
  const roles = map.roles ?? [];
  if (roles.length > 0) {
    parts.push(
      roles.length <= 2
        ? `Shared with ${roles.map((r) => r.name).join(" and ")}`
        : `Shared with ${roles.length} roles`,
    );
  }
  const count = map.activeKeyCount ?? 0;
  if (count > 0) parts.push(`${count === 1 ? "1 key" : `${count} keys`}`);
  if (parts.length === 0) return null;
  return roles.length > 0 ? parts.join(" · ") : `Shared · ${parts.join("")}`;
}

export function MapsHomePage() {
  const user = useCurrentUser();
  const isAdmin = user.isAdmin;
  const [, navigate] = useLocation();
  const { data, error, isLoading, mutate } = useSWR<{ maps: MapSummary[] }, ApiError>(LIST);
  const empty = data !== undefined && data.maps.length === 0;
  const { data: layersData } = useSWR<{ layers: Layer[] }, ApiError>(empty ? "/api/layers" : null);
  const [titleAction, setTitleAction] = useState<TitleAction | null>(null);
  const [toDelete, setToDelete] = useState<MapSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const newButton = (
    <Button variant="primary" onClick={() => setTitleAction({ kind: "create" })}>
      <LuPlus className="size-4" aria-hidden />
      New map
    </Button>
  );

  async function remove() {
    if (!toDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api<void>(`${LIST}/${toDelete.id}`, { method: "DELETE" });
      await mutate(
        (current) =>
          current ? { maps: current.maps.filter((item) => item.id !== toDelete.id) } : current,
        { revalidate: false },
      );
      setNotice(`“${toDelete.title}” was deleted.`);
      setToDelete(null);
    } catch (caught) {
      setDeleteError(toMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  let content: React.ReactNode;
  if (isLoading) {
    content = (
      <div className="flex justify-center py-12">
        <Spinner label="Loading maps" />
      </div>
    );
  } else if (error || !data) {
    content = (
      <Alert title="The maps could not be loaded">{error?.message ?? "No data received."}</Alert>
    );
  } else if (data.maps.length === 0) {
    content =
      layersData === undefined ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading layers" />
        </div>
      ) : layersData.layers.length === 0 ? (
        isAdmin ? (
          <EmptyState
            title="No maps yet"
            action={
              <Link href="/layers/new" className={LINK_BUTTON}>
                <LuPlus className="size-4" aria-hidden />
                Add a layer
              </Link>
            }
          >
            <p>Maps arrange your layers for sharing. Start by adding a layer, then make a map.</p>
          </EmptyState>
        ) : (
          <EmptyState title="No maps yet">
            <p>No layers are shared with your role yet. Ask an admin.</p>
          </EmptyState>
        )
      ) : (
        <EmptyState title="No maps yet" action={newButton}>
          <p>Make a map to arrange your layers over a basemap.</p>
        </EmptyState>
      );
  } else {
    content = (
      <ul aria-label="Maps" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {data.maps.map((map) => {
          const editable = canEditMap(map, user);
          const owner = mapOwnerId(map) === user.id ? null : mapOwnerName(map);
          return (
            <li
              key={map.id}
              aria-label={map.title}
              className="flex flex-col rounded-lg border border-neutral-200 bg-surface p-4"
            >
              <div className="flex items-start justify-between gap-2">
                <Link
                  href={`/maps/${map.id}`}
                  className="min-w-0 text-base font-semibold text-neutral-900 hover:text-link-strong hover:underline"
                >
                  {map.title}
                </Link>
                <SharingBadge map={map} />
              </div>
              {map.description && (
                <p className="mt-1 line-clamp-2 text-sm text-neutral-600">{map.description}</p>
              )}
              <dl className="mt-3 space-y-1 text-sm text-neutral-600">
                <div className="flex items-center gap-1.5">
                  <dt className="sr-only">Layers</dt>
                  <LuLayers className="size-4 text-neutral-400" aria-hidden />
                  <dd>{map.layerCount === 1 ? "1 layer" : `${map.layerCount} layers`}</dd>
                </div>
                <div>
                  <dt className="sr-only">Basemap</dt>
                  <dd>{basemapLabel(map)}</dd>
                </div>
                <div>
                  <dt className="sr-only">Last change</dt>
                  <dd>
                    Updated <time dateTime={map.updatedAt}>{formatDate(map.updatedAt)}</time>
                  </dd>
                </div>
                {owner && (
                  <div>
                    <dt className="sr-only">Owner</dt>
                    <dd>By {owner}</dd>
                  </div>
                )}
              </dl>
              {(isAdmin || editable) && (
                <div className="mt-4 flex gap-1 border-t border-neutral-100 pt-3">
                  {isAdmin && (
                    <Button
                      variant="ghost"
                      aria-label={`Duplicate ${map.title}`}
                      title="Duplicate"
                      onClick={() => setTitleAction({ kind: "duplicate", map })}
                    >
                      <LuCopy className="size-4" aria-hidden />
                    </Button>
                  )}
                  {editable && (
                    <>
                      <Button
                        variant="ghost"
                        aria-label={`Rename ${map.title}`}
                        title="Rename"
                        onClick={() => setTitleAction({ kind: "rename", map })}
                      >
                        <LuPencil className="size-4" aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        aria-label={`Delete ${map.title}`}
                        title="Delete"
                        className="ml-auto"
                        onClick={() => {
                          setDeleteError(null);
                          setToDelete(map);
                        }}
                      >
                        <LuTrash2 className="size-4" aria-hidden />
                      </Button>
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title="Maps"
        description={
          isAdmin
            ? "Maps arrange your layers over a basemap. Share one from its editor: make it public, or give out keys."
            : "Your maps, and public maps. Your maps are private; only admins share maps."
        }
        actions={data && data.maps.length > 0 ? newButton : undefined}
      />
      {notice && (
        <div className="mb-4">
          <Alert tone="success">{notice}</Alert>
        </div>
      )}
      {content}
      {titleAction && (
        <MapTitleDialog
          action={titleAction}
          onClose={() => setTitleAction(null)}
          onDone={async (map) => {
            setTitleAction(null);
            if (titleAction.kind === "create") {
              navigate(`/maps/${map.id}`);
              return;
            }
            await mutate();
            setNotice(
              titleAction.kind === "duplicate"
                ? `“${map.title}” was created as a copy.`
                : `Renamed to “${map.title}”.`,
            );
          }}
        />
      )}
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && !deleting && setToDelete(null)}
        title={`Delete “${toDelete?.title ?? ""}”?`}
        confirmLabel="Delete map"
        tone="danger"
        busy={deleting}
        onConfirm={remove}
      >
        <p>
          The map is removed, and its style URL stops working. The layers on it are not touched.
        </p>
        {deleteError && (
          <div className="mt-3">
            <Alert>{deleteError}</Alert>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

function SharingBadge({ map }: { map: MapSummary }) {
  const label = sharingLabel(map);
  if (!label) return null;
  return (
    <span className="shrink-0">
      <Badge tone={map.visibility === "public" ? "green" : "blue"}>{label}</Badge>
    </span>
  );
}

function MapTitleDialog({
  action,
  onClose,
  onDone,
}: {
  action: TitleAction;
  onClose: () => void;
  onDone: (map: KartaMap) => Promise<void>;
}) {
  const initial =
    action.kind === "create"
      ? ""
      : action.kind === "rename"
        ? action.map.title
        : `${action.map.title} (copy)`.slice(0, 200);
  const [title, setTitle] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const trimmed = title.trim();

  const labels = {
    create: { title: "New map", submit: "Create map" },
    duplicate: { title: "Duplicate map", submit: "Duplicate" },
    rename: { title: "Rename map", submit: "Rename" },
  }[action.kind];

  async function submit() {
    if (trimmed === "") {
      setError("Give the map a title.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result =
        action.kind === "create"
          ? await api<{ map: KartaMap }>(LIST, { method: "POST", body: { title: trimmed } })
          : action.kind === "duplicate"
            ? await api<{ map: KartaMap }>(`${LIST}/${action.map.id}/duplicate`, {
                method: "POST",
                body: { title: trimmed },
              })
            : await api<{ map: KartaMap }>(`${LIST}/${action.map.id}`, {
                method: "PATCH",
                body: { title: trimmed },
              });
      await onDone(result.map);
    } catch (caught) {
      setError(toMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={labels.title}
      description={
        action.kind === "rename"
          ? "The slug stays the same; change it in the editor if needed."
          : undefined
      }
      submitLabel={labels.submit}
      busy={busy}
      submitDisabled={trimmed === "" || trimmed.length > 200}
      onSubmit={submit}
    >
      <TextField
        label="Title"
        value={title}
        maxLength={200}
        autoFocus
        error={error}
        onChange={(event) => setTitle(event.target.value)}
      />
    </FormDialog>
  );
}
