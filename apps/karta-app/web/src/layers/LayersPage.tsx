import { useEffect, useRef, useState } from "react";
import { LuPlus } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { NoTeamNote } from "../access/NoTeamNote.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Layer, UploadDetail } from "../api/types.ts";
import { can, canAddData, NEEDS_TEAM } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { isUploadedRaster, KIND_LABEL, rasterKind } from "../raster/raster.ts";
import { WithSample } from "../sample/SampleOffer.tsx";
import { BulkAction, type BulkFailure, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import { keptFileText, keptFor, useStorage } from "../uploads/storage.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { UploadDeleteError } from "../uploads/uploadInUse.tsx";
import { layerMessage } from "./messages.ts";
import { isRemote, protocolLabel } from "./remote.ts";
import {
  formatDate,
  formatGeometry,
  isDeletable,
  LayerIcon,
  MODE_LABEL,
  ModeBadge,
  RemoteBadges,
  RowsLimitedBadge,
  sourceName,
  VisibilityBadge,
} from "./shared.tsx";

const COLUMNS: TableColumn<Layer>[] = [
  {
    id: "title",
    header: "Title",
    accessorFn: (layer) => layer.title,
    enableSorting: true,
    enableHiding: false,
    cell: ({ row: { original: layer } }) => (
      <span className="flex flex-wrap items-center gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <LayerIcon layer={layer} />
          <Link href={`/layers/${layer.id}`} className="font-medium text-link hover:underline">
            {layer.title}
          </Link>
        </span>
        {/* Live is the usual mode: only the others are marked. Rasters are always published. */}
        {layer.mode !== "live" && !isUploadedRaster(layer) && <ModeBadge mode={layer.mode} />}
        {layer.access === "rows" && <RowsLimitedBadge />}
        <RemoteBadges layer={layer} />
      </span>
    ),
  },
  {
    id: "source",
    header: "Source",
    meta: { className: "font-mono text-xs text-neutral-700" },
    cell: ({ row: { original: layer } }) =>
      isRemote(layer)
        ? protocolLabel(layer.remote?.protocol)
        : isUploadedRaster(layer)
          ? "Uploaded raster"
          : layer.sourceTable
            ? sourceName(layer)
            : layer.sourceType === "upload"
              ? "Uploaded file"
              : "Database table",
  },
  {
    id: "kind",
    header: "Geometry",
    accessorFn: (layer) => layer.kind,
    meta: { className: "text-neutral-700" },
    cell: ({ row: { original: layer } }) =>
      layer.kind === "raster" ? (
        <RasterKindText layer={layer} />
      ) : (
        formatGeometry(layer.geometryType, layer.srid)
      ),
  },
  {
    id: "visibility",
    header: "Visibility",
    cell: ({ row }) => <VisibilityBadge visibility={row.original.visibility} />,
  },
  {
    id: "updated",
    header: "Updated",
    accessorFn: (layer) => layer.updatedAt,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => (
      <time dateTime={row.original.updatedAt}>{formatDate(row.original.updatedAt)}</time>
    ),
  },
];

const FILTERS: TableFilter<Layer>[] = [
  {
    id: "kind",
    label: "Kind",
    options: [
      { value: "vector", label: "Vector" },
      { value: "raster", label: "Raster" },
    ],
  },
  {
    id: "source",
    label: "Source",
    options: [
      { value: "postgis_table", label: "PostGIS table" },
      { value: "upload", label: "Upload" },
      { value: "remote", label: "Remote" },
    ],
  },
  {
    id: "mode",
    label: "Mode",
    options: Object.entries(MODE_LABEL).map(([value, label]) => ({ value, label })),
  },
  {
    id: "visibility",
    label: "Visibility",
    options: [
      { value: "private", label: "Private" },
      { value: "public", label: "Public" },
    ],
  },
];

/** The first failure in the panel's words, e.g. someone else's map uses the layer. */
const explainRefusal = (failures: BulkFailure<Layer>[]) => layerMessage(failures[0]?.error);

const LAYER_NOUN = ["layer", "layers"] as const;

/** Why a layer's file can't go with it, though the layer can: the file is then kept. */
const FILE_STAYS = new Set(["upload_in_use", "upload_changed", "upload_not_found", "not_in_team"]);

/** A file that was to go with its layer and stayed: why, as an error or in words. */
interface KeptFile {
  layer: Layer;
  why: unknown;
}

/**
 * Deletes the layer, and with `withFile` the file its data came from (D-258). A file
 * that another layer or a job uses, or that isn't the person's to delete, is kept:
 * the answer then says why.
 */
export async function deleteLayer(layer: Layer, withFile: boolean): Promise<KeptFile | null> {
  const path = `/api/layers/${layer.id}`;
  let why: unknown = null;
  if (withFile && layer.sourceType === "upload" && layer.uploadId) {
    try {
      const { uploadDeleted } = await api<{ uploadDeleted: boolean | null }>(
        `${path}?deleteUpload=${encodeURIComponent(layer.uploadId)}`,
        { method: "DELETE" },
      );
      return uploadDeleted === false
        ? { layer, why: "It could not be deleted from storage. Delete it in Files › Uploads." }
        : null;
    } catch (error) {
      if (!(error instanceof ApiError && FILE_STAYS.has(error.code))) throw error;
      why = error;
    }
  }
  await api(path, { method: "DELETE" });
  return why === null ? null : { layer, why };
}

/** The file an uploaded layer's data came from; null for any other layer. */
const fileOf = (layer: Layer) => (layer.sourceType === "upload" ? layer.uploadId : null);

/**
 * Deletes layers one by one where they came from the same file, so that the last of
 * them takes the file: at once, each would see the other still using it (D-258).
 * `kept` collects the files that stayed all the same. A file in `shared` is not asked
 * for: a layer that stays uses it, and the dialog has said so.
 */
function deleteInTurn(
  layers: Layer[],
  withFiles: boolean,
  kept: KeptFile[],
  shared: ReadonlySet<string> = new Set(),
): (layer: Layer) => Promise<void> {
  const last = new Map<string, string>();
  for (const layer of layers) {
    const file = fileOf(layer);
    if (file) last.set(file, layer.id);
  }
  const turns = new Map<string, Promise<unknown>>();
  const remove = async (layer: Layer, withFile: boolean) => {
    const stayed = await deleteLayer(layer, withFile);
    if (stayed) kept.push(stayed);
  };
  return (layer) => {
    const file = fileOf(layer);
    if (!file) return remove(layer, false);
    const before = turns.get(file) ?? Promise.resolve();
    // A layer that could not be deleted still uses the file, and the server says so.
    const mine = before
      .catch(() => undefined)
      .then(() => remove(layer, withFiles && !shared.has(file) && last.get(file) === layer.id));
    turns.set(file, mine);
    return mine;
  };
}

/** Files named in one toast; the rest are counted. */
const KEPT_SHOWN = 3;

/** For the toast: the files that stayed though their layers went, and why. */
function KeptFiles({ kept }: { kept: KeptFile[] }) {
  const more = kept.length - KEPT_SHOWN;
  return (
    <>
      <p>
        {kept.length === 1
          ? "1 uploaded file was kept, in Files › Uploads:"
          : `${kept.length} uploaded files were kept, in Files › Uploads:`}
      </p>
      <ul className="mt-1 space-y-1">
        {kept.slice(0, KEPT_SHOWN).map(({ layer, why }) => (
          <li key={layer.id} className="break-words">
            <Link href={`/files/uploads/${layer.uploadId}`} className="underline">
              The file of {layer.title}
            </Link>
            : {typeof why === "string" ? why : <UploadDeleteError error={why} />}
          </li>
        ))}
        {more > 0 && <li>{more === 1 ? "And 1 more file." : `And ${more} more files.`}</li>}
      </ul>
    </>
  );
}

/** What the dialog found out of a file: what it holds, and how many layers use it. */
interface FileFacts {
  size: number;
  layerCount: number;
}

/** The files as one key, for what was looked up of them. */
const filesKey = (files: string[]) => files.join(" ");

/**
 * Looks the files up while the dialog shows, and tells what it found: nothing of a file
 * that can't be read, as a publisher can't read another team's. `onKnown` once all answered.
 */
function FilesLookup({
  files,
  onKnown,
}: {
  files: string[];
  onKnown: (key: string, facts: Map<string, FileFacts>) => void;
}) {
  const key = filesKey(files);
  const { data } = useSWR<Map<string, FileFacts>, ApiError>(
    ["uploads of layers", ...files],
    async () => {
      const facts = new Map<string, FileFacts>();
      await Promise.all(
        files.map(async (id) => {
          try {
            const { upload } = await api<UploadDetail>(`/api/uploads/${encodeURIComponent(id)}`);
            facts.set(id, { size: upload.size, layerCount: upload.layerCount });
          } catch {
            // Not theirs to read: the server decides when the layer is deleted.
          }
        }),
      );
      return facts;
    },
    { shouldRetryOnError: false },
  );
  const tell = useRef(onKnown);
  tell.current = onKnown;
  useEffect(() => {
    if (data) tell.current(key, data);
  }, [data, key]);
  return null;
}

/** "the uploaded file", "the 2 uploaded files (3 KB in all)". */
function filesText(count: number, size: number | undefined): string {
  const one = count === 1;
  const files = one ? "the uploaded file" : `the ${count} uploaded files`;
  return size === undefined ? files : `${files} (${formatBytes(size)}${one ? "" : " in all"})`;
}

/** What happens to the files, as the box stands: the single dialog says it the same way. */
function filesSentence(count: number, keep: boolean, days: string): string {
  const one = count === 1;
  if (count === 0) return "";
  if (!keep)
    return one
      ? "The uploaded file is deleted too."
      : `The ${count} uploaded files are deleted too.`;
  const stay = one
    ? "The uploaded file stays in Files › Uploads"
    : `The ${count} uploaded files stay in Files › Uploads`;
  return days ? `${stay} for ${days}.` : `${stay}.`;
}

/** Said before the fact: files that stay because a layer that is not deleted uses them. */
const sharedSentence = (count: number): string =>
  count === 0
    ? ""
    : count === 1
      ? "1 uploaded file is kept: another layer uses it."
      : `${count} uploaded files are kept: other layers use them.`;

const layerCount = (count: number) => (count === 1 ? "1 layer" : `${count} layers`);

/**
 * The layers bulk bar (D-145): visibility and delete, one PATCH or DELETE per
 * layer, each for the ticked layers the user may do it to (D-169, D-170); an
 * action they can do to none of them isn't shown. A layer with row rules refuses to go public (D-055); that
 * failure is counted and shown, and its rules stay.
 */
function LayersBulkActions({ selected, clear }: { selected: Layer[]; clear: () => void }) {
  const canAdminister = can(useCurrentUser(), "administer");
  const { mutate } = useSWRConfig();
  const refresh = () => mutate((key) => typeof key === "string" && key.startsWith("/api/layers"));
  const setVisibility = (visibility: Layer["visibility"]) => (layer: Layer) =>
    api(`/api/layers/${layer.id}`, { method: "PATCH", body: { visibility } });
  const switchable = selected.filter((layer) => layer.canMakePublic);
  const deletable = selected.filter((layer) => isDeletable(layer, canAdminister));
  const toPublic = switchable.filter((layer) => layer.visibility !== "public");
  const toPrivate = switchable.filter((layer) => layer.visibility !== "private");
  const left = selected.length - deletable.length;
  // Their files go too, unless the person keeps them (D-258).
  const [keepFiles, setKeepFiles] = useState(false);
  const { storage } = useStorage();
  const [looked, setLooked] = useState<{ key: string; facts: Map<string, FileFacts> }>();
  // Each file once, however many of the layers came from it.
  const files = [...new Set(deletable.map(fileOf).filter((file) => file !== null))];
  // What the open dialog looked up of them; undefined until it has, for these files.
  const facts = looked?.key === filesKey(files) ? looked.facts : undefined;
  const chosen = (file: string) => deletable.filter((layer) => fileOf(layer) === file).length;
  // A file that a layer outside the choice uses stays, and is not asked for.
  const shared = files.filter((file) => (facts?.get(file)?.layerCount ?? 0) > chosen(file));
  const going = files.filter((file) => !shared.includes(file));
  const goingSize = going.every((file) => facts?.has(file))
    ? going.reduce((sum, file) => sum + (facts?.get(file)?.size ?? 0), 0)
    : undefined;
  if (switchable.length === 0 && deletable.length === 0) {
    return <span className="text-sm text-neutral-600">You can't change these layers.</span>;
  }
  return (
    <>
      {switchable.length > 0 && (
        <>
          <BulkAction
            label="Make public"
            disabled={toPublic.length === 0}
            confirm={{
              title: `Make ${layerCount(toPublic.length)} public?`,
              body: "Anyone can then read them without signing in, through /ogc and /pub. A layer with row rules is left private.",
              confirmLabel: "Make public",
            }}
            run={() =>
              runBulk(
                toPublic,
                setVisibility("public"),
                { past: "Made public", verb: "make public", noun: LAYER_NOUN },
                refresh,
                explainRefusal,
              )
            }
            onDone={clear}
          />
          <BulkAction
            label="Make private"
            disabled={toPrivate.length === 0}
            run={() =>
              runBulk(
                toPrivate,
                setVisibility("private"),
                { past: "Made private", verb: "make private", noun: LAYER_NOUN },
                refresh,
                explainRefusal,
              )
            }
            onDone={clear}
          />
        </>
      )}
      {deletable.length > 0 && (
        <BulkAction
          label="Delete"
          tone="danger"
          confirm={{
            title: `Delete ${layerCount(deletable.length)}?`,
            body: (
              <>
                <p>
                  Their styles, caches and builds go too, and maps that use them lose them. Layers
                  made from them keep their data, and are no longer made again. This cannot be
                  undone.
                </p>
                {left > 0 && (
                  <p className="mt-3">
                    The other {left} selected {left === 1 ? "is" : "are"} left as{" "}
                    {left === 1 ? "it is" : "they are"}: you can't delete{" "}
                    {left === 1 ? "it" : "them"}.
                  </p>
                )}
                {files.length > 0 && (
                  <FilesLookup
                    files={files}
                    onKnown={(key, found) => setLooked({ key, facts: found })}
                  />
                )}
                {deletable.some((layer) => layer.sourceType === "upload") && (
                  <p className="mt-3">
                    {[
                      "Data loaded from uploaded files goes too.",
                      filesSentence(going.length, keepFiles, keptFor(storage)),
                      sharedSentence(shared.length),
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  </p>
                )}
                {going.length > 0 && (
                  <div className="mt-3">
                    <div>
                      <Checkbox
                        checked={!keepFiles}
                        onCheckedChange={(next) => setKeepFiles(!next)}
                        label={`Also delete ${filesText(going.length, goingSize)}`}
                        description={`A file that another layer or a job still uses is kept. Untick to keep ${going.length === 1 ? "the file" : "every file"}. ${keptFileText(storage, "storage")}`}
                      />
                    </div>
                  </div>
                )}
              </>
            ),
            confirmLabel: "Delete layers",
            focusCancel: true,
            // Until the files are known, the dialog can't say which of them go.
            disabled: files.length > 0 && facts === undefined,
          }}
          run={() => {
            const kept: KeptFile[] = [];
            return runBulk(
              deletable,
              deleteInTurn(deletable, !keepFiles, kept, new Set(shared)),
              { past: "Deleted", verb: "delete", noun: LAYER_NOUN },
              refresh,
              explainRefusal,
              () => (kept.length > 0 ? <KeptFiles kept={kept} /> : null),
            );
          }}
          onDone={() => {
            setKeepFiles(false);
            clear();
          }}
        />
      )}
    </>
  );
}

/**
 * The layers list (docs/architecture/07-admin-panel.md, "Layers"): searched, filtered,
 * sorted and paged on the server (D-143).
 */
export function LayersPage() {
  const user = useCurrentUser();
  const canAdminister = can(user, "administer");
  const canAdd = canAddData(user);
  const [, navigate] = useLocation();
  const table = useTableView({ sort: "title", filters: ["kind", "source", "mode", "visibility"] });
  const { data, error } = useSWR<{ layers: Layer[]; total?: number }, ApiError>(
    `/api/layers?${table.query()}`,
    { keepPreviousData: true },
  );

  const addButton = canAdd ? (
    <Button variant="primary" onClick={() => navigate("/layers/new")}>
      <LuPlus className="size-4" aria-hidden />
      Add layer
    </Button>
  ) : undefined;

  return (
    <div>
      <PageHeader
        title="Layers"
        description={`Spatial data registered in ${APP_NAME}, served as tiles and features.`}
        actions={addButton}
      />
      <NoTeamNote />
      {error && !data ? (
        <Alert title="The layers could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="layers"
          label="Layers"
          mode="server"
          table={table}
          columns={COLUMNS}
          rows={data?.layers}
          total={data?.total}
          getRowId={(layer) => layer.id}
          rowLabel={(layer) => layer.title}
          filters={FILTERS}
          // Publishers get the tick boxes once a layer on the page is theirs to change.
          selectable={canAdminister || (data?.layers ?? []).some((layer) => layer.canManage)}
          bulkActions={(selected, clear) => <LayersBulkActions selected={selected} clear={clear} />}
          searchPlaceholder="Search title, table or keyword"
          skeletonColumns={5}
          empty={
            <EmptyState title="No layers yet" action={<WithSample>{addButton}</WithSample>}>
              {canAdminister
                ? "Add a layer from a PostGIS table or an uploaded file to publish it as tiles and features."
                : canAdd
                  ? "Upload a file to make your first layer."
                  : can(user, "manage_layers")
                    ? NEEDS_TEAM
                    : "There are no layers you can read yet. Ask an admin."}
            </EmptyState>
          }
        />
      )}
    </div>
  );
}

/** "Raster", and its kind for an uploaded one: "Raster · Data". */
function RasterKindText({ layer }: { layer: Layer }) {
  const kind = rasterKind(layer);
  return <>{kind ? `Raster · ${KIND_LABEL[kind]}` : "Raster"}</>;
}
