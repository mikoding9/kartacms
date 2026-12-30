/**
 * The maps list at /maps (the dashboard is home since D-145), most recently
 * updated first. Admins see every map; others their own maps and public maps
 * (D-085). New map asks for a title and opens the editor; a card the user may
 * edit can be renamed and deleted, and everyone can duplicate a map they see:
 * the copy is their own private map.
 *
 * D-152: each map shows its picture, through the panel's own URL whatever the
 * visibility; search, a "show" filter and the sort live in the URL; grid or
 * list (kept per browser), the list with bulk delete; actions in a ⋯ menu.
 *
 * D-226: the list comes in pages. The server searches, filters and sorts it.
 */

import { Toggle } from "@base-ui/react/toggle";
import { useEffect, useState } from "react";
import {
  LuCopy,
  LuExternalLink,
  LuGlobe,
  LuLayers,
  LuLayoutGrid,
  LuLink,
  LuList,
  LuLock,
  LuMap,
  LuPencil,
  LuPlus,
  LuTrash2,
} from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import { type ApiError, api, NO_DATA } from "../api/client.ts";
import type { KartaMap, Layer, MapSummary } from "../api/types.ts";
import { can, canAddData } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { markdownLine } from "../fields/markdown.ts";
import { formatDate } from "../layers/shared.tsx";
import { relativeTime } from "../notifications/format.ts";
import { WithSample } from "../sample/SampleOffer.tsx";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import { Select, ToggleGroup } from "../ui/controls.tsx";
import {
  ActionsMenu,
  Alert,
  Badge,
  Button,
  CardGridSkeleton,
  ConfirmDialog,
  DataTable,
  EmptyState,
  FormDialog,
  PageHeader,
  type PageMenuItem,
  Pager,
  SearchBox,
  Spinner,
  type TableColumn,
  TableSkeleton,
  type TableView,
  type TableViewHandle,
  TextField,
  useTableView,
} from "../ui/index.tsx";
import { RunningTitle } from "../ui/RunningTitle.tsx";
import { toast } from "../ui/toast.tsx";
import { forgetLastMap } from "./lastMap.ts";
import { MAPS, type MapList, type MapsQuery, mapsKey } from "./list.ts";
import { duplicateMessage, mapMessage } from "./messages.ts";
import { canEditMap, canWithdrawMap, mapOwnerId, mapOwnerName } from "./ownership.ts";

const LIST = MAPS;

const LINK_BUTTON =
  "inline-flex items-center gap-2 rounded-md bg-primary-600 px-3 py-1.5 text-sm font-medium text-on-primary " +
  "hover:bg-primary-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600";

type TitleAction = { kind: "create" } | { kind: "duplicate" | "rename"; map: MapSummary };

export function basemapLabel(map: MapSummary): string {
  if (map.noBasemap) return "No basemap";
  return map.basemapName ?? "Default basemap";
}

/**
 * "Public"; for a private map, what it is shared with: teams by name (D-133)
 * and the number of active keys, joined by " · "; null when neither.
 */
export function sharingLabel(
  map: Pick<MapSummary, "visibility" | "listed" | "activeKeyCount" | "teams">,
  /** The catalogue lists everything public. */
  listsAll = false,
) {
  // What an admin hasn't listed opens by its link alone (D-208).
  if (map.visibility === "public") {
    return map.listed === false && !listsAll ? "Public · not listed" : "Public";
  }
  const parts: string[] = [];
  const teams = map.teams ?? [];
  if (teams.length > 0) {
    parts.push(
      teams.length <= 2
        ? `Shared with ${teams.map((r) => r.name).join(" and ")}`
        : `Shared with ${teams.length} teams`,
    );
  }
  const count = map.activeKeyCount ?? 0;
  if (count > 0) parts.push(`${count === 1 ? "1 key" : `${count} keys`}`);
  if (parts.length === 0) return null;
  return teams.length > 0 ? parts.join(" · ") : `Shared · ${parts.join("")}`;
}

export function MapsHomePage() {
  const user = useCurrentUser();
  const canAdminister = can(user, "administer");
  const canAdd = canAddData(user);
  const [, navigate] = useLocation();
  const table = useTableView({ sort: DEFAULT_SORT, filters: ["show"] });
  const { view, update } = table;
  const { data, error, isLoading, mutate } = useSWR<MapList, ApiError>(mapsKey(listQuery(view)), {
    keepPreviousData: true,
  });
  /** No map at all, whatever is searched for. */
  const empty = data !== undefined && data.total === 0 && !table.narrowed;
  // Whether there is a layer to make a map of: one is enough to know.
  const { data: layersData } = useSWR<{ layers: Layer[] }, ApiError>(
    empty ? "/api/layers?limit=1" : null,
  );
  const pageCount = Math.max(1, Math.ceil((data?.total ?? 0) / view.size));
  // A page past the end (maps deleted) moves to the last page.
  const pastEnd = data !== undefined && view.page > pageCount;
  // Whoever went to the list is done with the map: Maps leads here again.
  useEffect(forgetLastMap, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `update` is new at each render.
  useEffect(() => {
    if (pastEnd) update({ page: pageCount });
  }, [pastEnd, pageCount]);
  const [titleAction, setTitleAction] = useState<TitleAction | null>(null);
  const [toDelete, setToDelete] = useState<MapSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [layout, setLayout] = useMapsLayout();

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
      // The page fills up again from the next one.
      await mutate();
      toast.success(`“${toDelete.title}” was deleted.`);
      setToDelete(null);
    } catch (caught) {
      setDeleteError(mapMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  async function makePrivate(map: MapSummary) {
    try {
      await api<{ map: KartaMap }>(`${LIST}/${encodeURIComponent(map.id)}/visibility`, {
        method: "POST",
        body: { visibility: "private" },
      });
      await mutate();
      const others = canAdminister && mapOwnerId(map) !== null && mapOwnerId(map) !== user.id;
      toast.success(
        others
          ? `“${map.title}” is private. Only an admin can make it public again.`
          : `“${map.title}” is private.`,
      );
    } catch (caught) {
      toast.error(mapMessage(caught), "The map could not be made private");
    }
  }

  const actions: MapActions = {
    duplicate: (map) => setTitleAction({ kind: "duplicate", map }),
    rename: (map) => setTitleAction({ kind: "rename", map }),
    makePrivate: (map) => void makePrivate(map),
    remove: (map) => {
      setDeleteError(null);
      setToDelete(map);
    },
  };

  let content: React.ReactNode;
  if (isLoading) {
    content =
      layout === "grid" ? (
        <CardGridSkeleton label="Loading maps" media />
      ) : (
        <TableSkeleton label="Loading maps" columns={6} />
      );
  } else if (error || !data) {
    content = <Alert title="The maps could not be loaded">{error?.message ?? NO_DATA}</Alert>;
  } else if (empty) {
    content =
      layersData === undefined ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading layers" />
        </div>
      ) : layersData.layers.length === 0 ? (
        canAdd ? (
          <EmptyState
            title="No maps yet"
            action={
              <WithSample>
                <Link href="/layers/new" className={LINK_BUTTON}>
                  <LuPlus className="size-4" aria-hidden />
                  Add a layer
                </Link>
              </WithSample>
            }
          >
            <p>Maps arrange your layers for sharing. Start by adding a layer, then make a map.</p>
          </EmptyState>
        ) : (
          <EmptyState title="No maps yet">
            <p>
              {can(user, "manage_layers")
                ? "A map needs a layer. Once an admin adds you to a team, you can upload a file to make one."
                : "There are no layers you can read yet. Ask an admin."}
            </p>
          </EmptyState>
        )
      ) : (
        <EmptyState title="No maps yet" action={<WithSample>{newButton}</WithSample>}>
          <p>Make a map to arrange your layers over a basemap.</p>
        </EmptyState>
      );
  } else {
    const shown = data.maps;
    const nothing = (
      <EmptyState
        title="No maps match"
        action={
          <Button variant="secondary" onClick={table.clear}>
            Clear filters
          </Button>
        }
      >
        <p>Try other words, or show every map.</p>
      </EmptyState>
    );
    content = (
      <div className="space-y-4">
        <MapsToolbar table={table} layout={layout} onLayout={setLayout} count={data.total} />
        {layout === "grid" ? (
          shown.length === 0 ? (
            nothing
          ) : (
            <>
              <ul
                aria-label="Maps"
                className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-5"
              >
                {shown.map((map) => (
                  <MapCard key={map.id} map={map} actions={actions} />
                ))}
              </ul>
              <Pager
                unit="Maps"
                page={view.page}
                pageCount={pageCount}
                size={view.size}
                matches={data.total}
                shown={shown.length}
                onPage={(page) => update({ page })}
                onSize={(size) => update({ size })}
              />
            </>
          )
        ) : (
          <MapsTable
            maps={shown}
            total={data.total}
            table={table}
            actions={actions}
            empty={nothing}
            onChanged={() => mutate()}
          />
        )}
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Maps"
        description={
          canAdminister
            ? "Maps arrange your layers over a basemap. Share one from its editor: make it public, or give out keys."
            : "Your maps, maps shared with your teams, and public maps. Yours are private until you share them with a team."
        }
        actions={data && !empty ? newButton : undefined}
      />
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
            toast.success(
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
  const { listsAll } = useCurrentUser();
  const label = sharingLabel(map, listsAll);
  if (!label) return null;
  return (
    <span className="shrink-0">
      <Badge tone={map.visibility === "public" ? "green" : "blue"}>{label}</Badge>
    </span>
  );
}

// --- Finding maps (D-152) ----------------------------------------------------------

export type MapsLayout = "grid" | "list";
const LAYOUT_KEY = "karta.maps.layout";

/** Grid or list, kept in this browser. */
function useMapsLayout(): [MapsLayout, (layout: MapsLayout) => void] {
  const [layout, setLayout] = useState<MapsLayout>(() => {
    try {
      return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "grid";
    } catch {
      return "grid";
    }
  });
  return [
    layout,
    (next) => {
      setLayout(next);
      try {
        localStorage.setItem(LAYOUT_KEY, next);
      } catch {
        // Storage off: the choice lasts for this page only.
      }
    },
  ];
}

const SHOW_OPTIONS = [
  { value: "mine", label: "My maps" },
  { value: "others", label: "Others' maps" },
  { value: "public", label: "Public maps" },
  { value: "unlisted", label: "Public, not listed" },
];

const DEFAULT_SORT = "-updated";

const SORT_OPTIONS = [
  { value: DEFAULT_SORT, label: "Recently updated" },
  { value: "title", label: "Title (A to Z)" },
  { value: "-created", label: "Newest" },
];

/** What the list sorts by: the ids of the table's columns, and the API's names. */
const SORTS = new Set(["title", "updated", "created", "layers", "owner"]);

/** What each choice of "show" asks the server for. */
const SHOW_QUERY: Record<string, Partial<MapsQuery>> = {
  mine: { owner: "me" },
  others: { owner: "others" },
  public: { visibility: "public" },
  unlisted: { visibility: "public", listed: false },
};

/** The page of the list that the view shows. A sort or a choice the list doesn't know counts as none. */
export function listQuery(view: TableView): MapsQuery {
  return {
    q: view.q.trim() || undefined,
    ...SHOW_QUERY[view.filters.show ?? ""],
    sort: SORTS.has(view.sort.replace(/^-/, "")) ? view.sort : DEFAULT_SORT,
    limit: view.size,
    offset: (view.page - 1) * view.size,
  };
}

function MapsToolbar({
  table,
  layout,
  onLayout,
  count,
}: {
  table: TableViewHandle;
  layout: MapsLayout;
  onLayout: (layout: MapsLayout) => void;
  count: number;
}) {
  const { view, update } = table;
  const { listsAll } = useCurrentUser();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <SearchBox
        value={view.q}
        placeholder="Search maps"
        label="Search maps"
        onChange={(q) => update({ q })}
      />
      <Select
        aria-label="Show"
        className="!w-auto min-w-36"
        value={view.filters.show ?? ""}
        onValueChange={(show) => update({ filters: { show } })}
        options={[
          { value: "", label: "All maps" },
          ...SHOW_OPTIONS.filter((option) => option.value !== "unlisted" || !listsAll),
        ]}
      />
      {layout === "grid" && (
        <Select
          aria-label="Sort by"
          className="!w-auto min-w-44"
          value={SORT_OPTIONS.some((o) => o.value === view.sort) ? view.sort : DEFAULT_SORT}
          onValueChange={(sort) => update({ sort })}
          options={SORT_OPTIONS}
        />
      )}
      <p className="text-sm text-neutral-500" aria-live="polite">
        {count === 1 ? "1 map" : `${count} maps`}
      </p>
      <ToggleGroup
        aria-label="Layout"
        value={[layout]}
        onValueChange={(next) => {
          const [chosen] = next;
          if (chosen === "grid" || chosen === "list") onLayout(chosen);
        }}
        className="ml-auto inline-flex rounded-md border border-neutral-300 bg-surface p-0.5"
      >
        {(
          [
            ["grid", "Grid view", LuLayoutGrid],
            ["list", "List view", LuList],
          ] as const
        ).map(([value, label, Icon]) => (
          <Toggle
            key={value}
            value={value}
            aria-label={label}
            title={label}
            className="inline-flex size-8 items-center justify-center rounded text-neutral-500 hover:text-neutral-900 data-pressed:bg-neutral-100 data-pressed:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
          >
            <Icon className="size-4" aria-hidden />
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}

interface MapActions {
  /** For every map in the list: the server copies any map its caller reads (D-085). */
  duplicate: (map: MapSummary) => void;
  rename: (map: MapSummary) => void;
  makePrivate: (map: MapSummary) => void;
  remove: (map: MapSummary) => void;
}

/** The ⋯ menu of a map: what this user may do with it. */
function MapMenu({ map, actions }: { map: MapSummary; actions: MapActions }) {
  const user = useCurrentUser();
  const editable = canEditMap(map, user);
  const viewer = `/m/${encodeURIComponent(map.slug)}`;
  const items: PageMenuItem[] = [];
  if (map.visibility === "public") {
    items.push({
      label: "Open viewer",
      icon: <LuExternalLink className="size-4" aria-hidden />,
      onSelect: () => window.open(viewer, "_blank", "noopener"),
    });
    items.push({
      label: "Copy viewer link",
      icon: <LuLink className="size-4" aria-hidden />,
      onSelect: () => {
        navigator.clipboard.writeText(new URL(viewer, window.location.origin).toString()).then(
          () => toast.success("Link copied."),
          () => toast.error("The link could not be copied."),
        );
      },
    });
  }
  items.push({
    label: "Duplicate",
    icon: <LuCopy className="size-4" aria-hidden />,
    onSelect: () => actions.duplicate(map),
  });
  if (editable) {
    items.push({
      label: "Rename",
      icon: <LuPencil className="size-4" aria-hidden />,
      onSelect: () => actions.rename(map),
    });
  }
  if (canWithdrawMap(map, user)) {
    if (map.visibility === "public") {
      items.push({
        label: "Make private",
        icon: <LuLock className="size-4" aria-hidden />,
        onSelect: () => actions.makePrivate(map),
      });
    }
    items.push({
      label: "Delete",
      danger: true,
      icon: <LuTrash2 className="size-4" aria-hidden />,
      onSelect: () => actions.remove(map),
    });
  }
  if (items.length === 0) return null;
  return <ActionsMenu items={items} label={`More actions for ${map.title}`} />;
}

/** How many layer names the placeholder has room for. */
const SHOWN_TITLES = 4;

/** The layers' names, top first, where there is no picture to tell maps apart (D-198). */
function LayerNames({ map }: { map: MapSummary }) {
  const titles = (map.layerTitles ?? []).slice(0, SHOWN_TITLES);
  const more = map.layerCount - titles.length;
  return (
    <ul
      aria-label="Layers on this map"
      className="relative flex w-full flex-col items-start gap-1.5 p-4 pr-14"
    >
      {titles.map((title, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: titles may repeat, and the list has no state.
          key={index}
          className="flex max-w-full items-center gap-1.5 rounded border border-neutral-200 bg-surface px-2 py-1 text-xs text-neutral-700"
        >
          <LuLayers aria-hidden className="size-3.5 shrink-0 text-primary-300" />
          <span className="truncate">{title}</span>
        </li>
      ))}
      {more > 0 && <li className="px-2 text-xs text-neutral-500">and {more} more</li>}
    </ul>
  );
}

/**
 * The map's picture (D-123, D-152), or a drawn placeholder until it is saved once:
 * with its layers' names where there is room (`names`).
 */
function MapPicture({
  map,
  className,
  names = false,
}: {
  map: MapSummary;
  className: string;
  names?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const url = map.panelThumbnailUrl;
  return (
    <div className={`relative overflow-hidden bg-neutral-100 ${className}`}>
      {url && !failed ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 motion-safe:group-hover:scale-105"
        />
      ) : (
        <div
          data-testid="map-placeholder"
          className="absolute inset-0 flex items-center justify-center bg-linear-to-br from-primary-50 via-neutral-50 to-neutral-100"
        >
          <div
            aria-hidden
            className="absolute inset-0 opacity-60 [background-image:linear-gradient(var(--color-neutral-200)_1px,transparent_1px),linear-gradient(90deg,var(--color-neutral-200)_1px,transparent_1px)] [background-size:24px_24px]"
          />
          {names && map.layerTitles?.length ? (
            <LayerNames map={map} />
          ) : (
            <LuMap aria-hidden className="relative size-9 text-primary-300" />
          )}
        </div>
      )}
    </div>
  );
}

/** "AL" for "Ada Lovelace". */
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

function Updated({ iso }: { iso: string }) {
  return (
    <span>
      Updated{" "}
      <time dateTime={iso} title={formatDate(iso)}>
        {relativeTime(iso)}
      </time>
    </span>
  );
}

const CHIP =
  "inline-flex items-center gap-1 rounded bg-neutral-100 px-2 py-0.5 text-xs text-neutral-700";

function MapCard({ map, actions }: { map: MapSummary; actions: MapActions }) {
  const user = useCurrentUser();
  const owner = mapOwnerId(map) === user.id ? null : mapOwnerName(map);
  return (
    <li
      aria-label={map.title}
      className="group relative flex flex-col overflow-hidden rounded-lg border border-neutral-200 bg-surface shadow-xs transition hover:border-neutral-300 hover:shadow-md focus-within:ring-2 focus-within:ring-primary-600 motion-safe:hover:-translate-y-0.5"
    >
      <MapPicture map={map} className="aspect-[16/10]" names />
      <div className="absolute top-2 right-2 z-10">
        <MapMenu map={map} actions={actions} />
      </div>
      <div className="flex flex-1 flex-col p-4">
        <div className="flex items-start justify-between gap-2">
          <Link
            href={`/maps/${map.id}`}
            className="block min-w-0 flex-1 text-base font-semibold text-neutral-900 after:absolute after:inset-0 after:content-[''] focus-visible:outline-none group-hover:text-link-strong"
          >
            <RunningTitle>{map.title}</RunningTitle>
          </Link>
          <SharingBadge map={map} />
        </div>
        {map.description && (
          <p className="mt-1 line-clamp-2 text-sm text-neutral-600">
            {markdownLine(map.description)}
          </p>
        )}
        <dl className="mt-3 flex flex-wrap gap-1.5">
          <div className={CHIP}>
            <dt className="sr-only">Layers</dt>
            <LuLayers className="size-3.5 text-neutral-400" aria-hidden />
            <dd>{map.layerCount === 1 ? "1 layer" : `${map.layerCount} layers`}</dd>
          </div>
          <div className={CHIP}>
            <dt className="sr-only">Basemap</dt>
            <LuGlobe className="size-3.5 text-neutral-400" aria-hidden />
            <dd>{basemapLabel(map)}</dd>
          </div>
        </dl>
        <div className="mt-auto flex items-center justify-between gap-2 pt-4 text-xs text-neutral-500">
          <Updated iso={map.updatedAt} />
          {owner && (
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden
                className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary-100 text-[0.625rem] font-semibold text-primary-800"
              >
                {initials(owner)}
              </span>
              <span className="truncate">By {owner}</span>
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

const MAP_NOUN = ["map", "maps"] as const;
const mapCount = (count: number) => (count === 1 ? "1 map" : `${count} maps`);

function MapsTable({
  maps,
  total,
  table,
  actions,
  empty,
  onChanged,
}: {
  /** The maps of the page. */
  maps: MapSummary[];
  /** The maps that match, on every page. */
  total: number;
  table: TableViewHandle;
  actions: MapActions;
  empty: React.ReactNode;
  onChanged: () => void;
}) {
  const user = useCurrentUser();
  const columns: TableColumn<MapSummary>[] = [
    {
      id: "picture",
      header: () => <span className="sr-only">Picture</span>,
      enableSorting: false,
      enableHiding: false,
      cell: ({ row }) => <MapPicture map={row.original} className="aspect-[16/10] w-20 rounded" />,
    },
    {
      id: "title",
      header: "Title",
      accessorFn: (map) => map.title.toLowerCase(),
      enableSorting: true,
      enableHiding: false,
      cell: ({ row }) => (
        // A table widens for its text; this keeps a long title from taking the other columns' room.
        <div className="w-max max-w-[clamp(12rem,22vw,28rem)]">
          <Link
            href={`/maps/${row.original.id}`}
            title={row.original.title}
            className="block truncate font-medium text-neutral-900 hover:text-link-strong hover:underline"
          >
            {row.original.title}
          </Link>
          {row.original.description && (
            <p className="line-clamp-1 text-xs text-neutral-500">
              {markdownLine(row.original.description)}
            </p>
          )}
        </div>
      ),
    },
    {
      id: "sharing",
      header: "Sharing",
      enableSorting: false,
      cell: ({ row }) => <SharingBadge map={row.original} />,
    },
    {
      id: "layers",
      header: "Layers",
      accessorFn: (map) => map.layerCount,
      enableSorting: true,
      cell: ({ row }) => row.original.layerCount,
    },
    {
      id: "basemap",
      header: "Basemap",
      enableSorting: false,
      cell: ({ row }) => basemapLabel(row.original),
    },
    {
      id: "owner",
      header: "Owner",
      accessorFn: (map) => (mapOwnerName(map) ?? "").toLowerCase(),
      enableSorting: true,
      cell: ({ row }) =>
        mapOwnerId(row.original) === user.id ? "You" : (mapOwnerName(row.original) ?? "—"),
    },
    {
      id: "updated",
      header: "Updated",
      accessorFn: (map) => map.updatedAt,
      enableSorting: true,
      cell: ({ row }) => (
        <time dateTime={row.original.updatedAt} title={formatDate(row.original.updatedAt)}>
          {relativeTime(row.original.updatedAt)}
        </time>
      ),
    },
    {
      id: "created",
      header: "Created",
      accessorFn: (map) => map.createdAt,
      enableSorting: true,
      cell: ({ row }) => formatDate(row.original.createdAt),
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableSorting: false,
      enableHiding: false,
      cell: ({ row }) => (
        <div className="flex justify-end">
          <MapMenu map={row.original} actions={actions} />
        </div>
      ),
    },
  ];
  return (
    <DataTable
      id="maps"
      label="Maps"
      mode="server"
      table={table}
      columns={columns}
      rows={maps}
      total={total}
      getRowId={(map) => map.id}
      rowLabel={(map) => map.title}
      defaultHidden={["created"]}
      selectable
      canSelect={(map) => canWithdrawMap(map, user)}
      bulkActions={(selected, clear) => (
        <BulkAction
          label="Delete"
          tone="danger"
          confirm={{
            title: `Delete ${mapCount(selected.length)}?`,
            body: "Their style URLs stop working. The layers on them are not touched. This cannot be undone.",
            confirmLabel: "Delete maps",
          }}
          run={() =>
            runBulk(
              selected,
              (map) => api<void>(`${LIST}/${map.id}`, { method: "DELETE" }),
              { past: "Deleted", verb: "delete", noun: MAP_NOUN },
              onChanged,
            )
          }
          onDone={clear}
        />
      )}
      empty={empty}
    />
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
  const isAdmin = can(useCurrentUser(), "administer");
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
      // An admin reads every layer: for them the code means one deleted meanwhile.
      setError(
        action.kind === "duplicate" && !isAdmin ? duplicateMessage(caught) : mapMessage(caught),
      );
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
