import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import { LuCircleStop, LuDownload, LuTrash2, LuUpload } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type { MyStorage, ShownUpload, Upload, UploadDetail } from "../api/types.ts";
import { can, canAddData, NEEDS_TEAM } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { FilesTabs } from "../files/FilesTabs.tsx";
import { Card } from "../layers/shared.tsx";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Button,
  ButtonAnchor,
  ButtonLink,
  ConfirmDialog,
  DataTable,
  EmptyState,
  PageHeader,
  Spinner,
  type TableColumn,
  type TableFilter,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { expiryText, STORAGE_KEY, useStorage } from "../uploads/storage.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { LayerLinks, UploadDeleteError, UploadDeleteFailures } from "../uploads/uploadInUse.tsx";
import { JobsTable } from "./JobsPage.tsx";
import {
  formatShortDateTime,
  isJobActive,
  isUploadActive,
  LOOSE_POLL_MS,
  needsSystem,
  POLL_MS,
  Time,
  UPLOAD_STATUS_OPTIONS,
  UploadStatusBadge,
  uploadsRefreshInterval,
  usePolledSWR,
} from "./shared.tsx";

// Rarely needed, so it isn't in the panel's first load.
const LoadWithSystem = lazy(() => import("../uploads/LoadWithSystem.tsx"));

const downloadHref = (upload: Upload) => `/api/uploads/${encodeURIComponent(upload.id)}/download`;

/** Why the upload can't be deleted now (D-156), or null; the server checks again. */
function deleteBlock({ status, inUse }: ShownUpload): string | null {
  if (status === "pending")
    return "The file is still being uploaded. Abort it in the uploads list first.";
  if (inUse === "layer") return "A layer uses this file.";
  if (inUse === "job") return "A job is still using this file.";
  return null;
}

type RowAction = { kind: "abort" | "delete"; upload: ShownUpload };

/** The lists of uploads, and what the person stores: both change when a file goes. */
const showsUploads = (key: unknown) =>
  typeof key === "string" && (key.startsWith("/api/uploads") || key === STORAGE_KEY);

/** Whether the upload has a stored file: one being sent or aborted has none to speak of. */
const hasFile = ({ status }: Upload) => status !== "pending" && status !== "aborted";

/** A link inside a sentence: underlined, as colour alone does not tell it from the text. */
const LINK = "text-link underline";

/** "Roads" as a link, or "a layer" for one the person can't open. */
function EarlierLayer({ upload }: { upload: ShownUpload }) {
  const layer = upload.earlierOf?.layer;
  return layer ? (
    <Link href={`/layers/${layer.id}`} className={LINK}>
      {layer.title}
    </Link>
  ) : (
    "a layer"
  );
}

/** "Deleted after Dec 30, 10:00", or that it goes at the next clean-up once that time is past. */
function deletedText(deletedAfter: string): string {
  return new Date(deletedAfter).getTime() <= Date.now()
    ? "Deleted at the next clean-up"
    : `Deleted after ${formatShortDateTime(deletedAfter)}`;
}

/**
 * What uses the file (D-258): its layers by name, a job, or nothing, in which case it
 * can be deleted to make room. An earlier file of a layer whose data was replaced says so,
 * and when it goes. One line, cut short with the whole of it as its title.
 */
function UsedBy({ upload }: { upload: ShownUpload }) {
  if (!hasFile(upload)) return "—";
  if (upload.inUse === "layer") {
    const more = upload.layerCount - upload.layers.length;
    if (upload.layers.length === 0) {
      return upload.layerCount > 1 ? `${upload.layerCount} layers` : "A layer";
    }
    const rest = more > 0 ? ` +${more} more` : "";
    return (
      <span
        className="block truncate"
        title={`${upload.layers.map((layer) => layer.title).join(", ")}${rest}`}
      >
        <LayerLinks layers={upload.layers} className={LINK} />
        {rest}
      </span>
    );
  }
  if (upload.inUse === "job") return "A job";
  if (upload.earlierOf) {
    const { deletedAfter, layer } = upload.earlierOf;
    return (
      <>
        <span className="block truncate" title={`Earlier file of ${layer?.title ?? "a layer"}`}>
          Earlier file of <EarlierLayer upload={upload} />
        </span>
        {deletedAfter && (
          <span className="block truncate text-xs text-neutral-500">
            {deletedText(deletedAfter)}
          </span>
        )}
      </>
    );
  }
  return "Nothing";
}

/** The end of a row: Download, and Delete, or Abort while the file is being sent. */
function UploadActions({
  upload,
  onAsk,
}: {
  upload: ShownUpload;
  onAsk: (action: RowAction) => void;
}) {
  const reasonId = useId();
  const block = deleteBlock(upload);
  return (
    <div className="flex items-center justify-end gap-1">
      {upload.canDownload && (
        <a
          href={downloadHref(upload)}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-link-strong hover:bg-primary-50"
          aria-label={`Download ${upload.filename}`}
        >
          <LuDownload className="size-4" aria-hidden />
          Download
        </a>
      )}
      {upload.status === "pending" ? (
        <Button
          variant="ghost"
          className="px-2 py-1"
          aria-label={`Abort ${upload.filename}`}
          onClick={() => onAsk({ kind: "abort", upload })}
        >
          <LuCircleStop className="size-4" aria-hidden />
          Abort
        </Button>
      ) : (
        <Tooltip label={block ?? "Delete"}>
          <Button
            variant="ghost"
            aria-label={`Delete ${upload.filename}`}
            aria-describedby={block ? reasonId : undefined}
            disabled={block !== null}
            focusableWhenDisabled
            className="p-1.5 data-disabled:cursor-not-allowed data-disabled:text-neutral-400"
            onClick={() => onAsk({ kind: "delete", upload })}
          >
            <LuTrash2 className="size-4" aria-hidden />
          </Button>
        </Tooltip>
      )}
      {block && (
        <span id={reasonId} className="sr-only">
          {block}
        </span>
      )}
    </div>
  );
}

const COLUMNS: TableColumn<ShownUpload>[] = [
  {
    id: "filename",
    header: "File",
    accessorFn: (upload) => upload.filename,
    enableSorting: true,
    enableHiding: false,
    cell: ({ row }) => (
      <Link
        href={`/files/uploads/${row.original.id}`}
        className="font-medium text-link hover:underline"
      >
        {row.original.filename}
      </Link>
    ),
  },
  {
    id: "size",
    header: "Size",
    accessorFn: (upload) => upload.size,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-700" },
    cell: ({ row }) => formatBytes(row.original.size),
  },
  {
    id: "status",
    header: "Status",
    accessorFn: (upload) => upload.status,
    enableSorting: true,
    cell: ({ row }) => <UploadStatusBadge status={row.original.status} />,
  },
  {
    id: "use",
    header: "Used by",
    meta: { className: "min-w-44 max-w-64 text-neutral-700" },
    cell: ({ row }) => <UsedBy upload={row.original} />,
  },
  {
    id: "by",
    header: "Uploaded by",
    meta: { className: "max-w-40 text-neutral-700" },
    // A member is told their own name only (D-220). Nobody: the person is gone, or a
    // schedule fetched the file.
    cell: ({ row }) => {
      const by = row.original.uploadedBy;
      const name = by ? (by.name ?? "Someone else") : "—";
      return (
        <span className="block truncate" title={by?.name ?? undefined}>
          {name}
        </span>
      );
    },
  },
  {
    id: "team",
    header: "Team",
    meta: { className: "text-neutral-700" },
    cell: ({ row }) => row.original.team?.name ?? "—",
  },
  {
    id: "created",
    header: "Uploaded",
    accessorFn: (upload) => upload.createdAt,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => <Time iso={row.original.createdAt} />,
  },
];

/** The API's `unused` (D-258). */
const UNUSED = "unused";
const USED_BY = "Used by";
interface UploadsAnswer {
  uploads: ShownUpload[];
  total?: number;
  totalSize?: number;
  /** Of `totalSize`: what counts for the person's own storage. */
  ownSize?: number;
}
const FILTERS: TableFilter<ShownUpload>[] = [
  { id: "status", label: "Status", options: UPLOAD_STATUS_OPTIONS },
  {
    id: UNUSED,
    label: USED_BY,
    options: [
      { value: "true", label: "No layer uses it" },
      { value: "false", label: "In use" },
    ],
  },
];

const uploadCount = (count: number) => (count === 1 ? "1 upload" : `${count} uploads`);
const fileCount = (count: number) => (count === 1 ? "1 file" : `${count} files`);
const sizeOf = (uploads: Upload[]) =>
  uploads.filter(hasFile).reduce((sum, upload) => sum + upload.size, 0);

/** Names shown in a sentence; the rest are counted. */
const NAMES_SHOWN = 3;
function names(uploads: Upload[]): string {
  const more = uploads.length - NAMES_SHOWN;
  const shown = uploads.slice(0, NAMES_SHOWN).map((upload) => upload.filename);
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

/** For the delete questions: whose room a file frees when it is not the person's own. */
function NotMine({ uploads }: { uploads: ShownUpload[] }) {
  const others = uploads.filter((upload) => hasFile(upload) && !upload.mine);
  if (others.length === 0) return null;
  return (
    <p className="mt-3">
      {uploads.length === 1
        ? "You did not upload this file: deleting it makes room for the person who did, not for you."
        : others.length === uploads.length
          ? "You did not upload these files: deleting them makes room for the people who did, not for you."
          : `${others.length === 1 ? "1 of these files was" : `${others.length} of these files were`} not uploaded by you (${names(others)}): deleting ${others.length === 1 ? "it" : "them"} makes room for the ${others.length === 1 ? "person" : "people"} who did, not for you.`}
    </p>
  );
}

/** For the delete questions: what an earlier file of a living layer is. */
function EarlierWarning({ uploads }: { uploads: ShownUpload[] }) {
  const earlier = uploads.filter((upload) => upload.earlierOf);
  const [only] = earlier;
  if (!only) return null;
  return (
    <p className="mt-3">
      {uploads.length === 1 ? (
        <>
          This is an earlier file of <EarlierLayer upload={only} />, whose data was replaced since.
        </>
      ) : (
        `${earlier.length === 1 ? "1 of these files is an earlier file" : `${earlier.length} of these files are earlier files`} of a layer whose data was replaced since (${names(earlier)}).`
      )}{" "}
      {APP_NAME} keeps the file before the present one so that the earlier data can be loaded again.
      The layer itself is not changed.
    </p>
  );
}

/**
 * The uploads bulk bar (D-145). An upload still being sent (pending) can be
 * aborted, which frees its storage; any other upload no layer or job uses can
 * be deleted (D-156). The server refuses the rest, and the toast says why.
 */
function UploadsBulkActions({ selected, clear }: { selected: ShownUpload[]; clear: () => void }) {
  const { mutate } = useSWRConfig();
  const refresh = () => mutate(showsUploads);
  const pending = selected.filter((upload) => upload.status === "pending");
  // What the page knows to be in use is not asked for: the server would refuse it.
  const kept = selected.filter((upload) => upload.status !== "pending" && upload.inUse !== null);
  const sent = selected.filter((upload) => upload.status !== "pending" && upload.inUse === null);
  const left = [
    kept.length > 0 &&
      `${kept.length === 1 ? "1 selected file is" : `${kept.length} selected files are`} still used by a layer or a job and ${kept.length === 1 ? "is" : "are"} kept: ${names(kept)}.`,
    pending.length > 0 && "Uploads still being sent are left as they are: abort them first.",
  ].filter(Boolean);
  return (
    <>
      <BulkAction
        label={`Abort ${pending.length || ""}`.trim()}
        tone="danger"
        disabled={pending.length === 0}
        confirm={{
          title: `Abort ${uploadCount(pending.length)}?`,
          body:
            pending.length < selected.length
              ? `Only uploads still being sent can be aborted; the other ${selected.length - pending.length} selected are left as they are.`
              : "What was sent so far is discarded.",
          confirmLabel: "Abort uploads",
        }}
        run={() =>
          runBulk(
            pending,
            (upload) => api(`/api/uploads/${upload.id}/abort`, { method: "POST" }),
            { past: "Aborted", verb: "abort", noun: ["upload", "uploads"] },
            refresh,
          )
        }
        onDone={clear}
      />
      <BulkAction
        label={`Delete ${sent.length || ""}`.trim()}
        tone="danger"
        disabled={sent.length === 0}
        confirm={{
          title: `Delete ${uploadCount(sent.length)}?`,
          body: (
            <>
              <p>
                {sent.length === 1
                  ? `The stored file (${formatBytes(sizeOf(sent))}) and its record are deleted.`
                  : `The ${sent.length} stored files (${formatBytes(sizeOf(sent))} in all) and their records are deleted.`}{" "}
                This cannot be undone.
              </p>
              <p className="mt-3">{["No layer is deleted.", ...left].join(" ")}</p>
              <EarlierWarning uploads={sent} />
              <NotMine uploads={sent} />
            </>
          ),
          confirmLabel: "Delete uploads",
        }}
        run={() =>
          runBulk(
            sent,
            (upload) => api<void>(`/api/uploads/${upload.id}`, { method: "DELETE" }),
            { past: "Deleted", verb: "delete", noun: ["upload", "uploads"] },
            refresh,
            (failures) => <UploadDeleteFailures failures={failures} />,
          )
        }
        onDone={clear}
      />
    </>
  );
}

/**
 * Files › Uploads: files sent to Karta, newest first, paged on the server (D-141,
 * D-143). Admins get every upload, publishers those of their teams (D-169).
 */
export function UploadsPage() {
  const user = useCurrentUser();
  const admin = can(user, "administer");
  const uploadButton = canAddData(user) ? (
    <ButtonLink href="/layers/new?source=upload" variant="primary">
      <LuUpload className="size-4" aria-hidden />
      Upload a file
    </ButtonLink>
  ) : undefined;
  const table = useTableView({ sort: "-created", filters: ["status", UNUSED] });
  const { storage } = useStorage();
  const [asked, setAsked] = useState<RowAction | null>(null);
  const columns = useMemo<TableColumn<ShownUpload>[]>(
    () => [
      ...COLUMNS,
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableHiding: false,
        cell: ({ row }) => <UploadActions upload={row.original} onAsk={setAsked} />,
      },
    ],
    [],
  );
  const { data, error } = usePolledSWR<UploadsAnswer>(
    `/api/uploads?${table.query()}`,
    uploadsRefreshInterval,
    { keepPreviousData: true, livePollMs: LOOSE_POLL_MS },
  );
  const onlyUnused = table.view.filters[UNUSED] === "true";
  // "Show these files" goes away as it is pressed: the focus moves to the filter it set.
  const tableArea = useRef<HTMLDivElement>(null);
  const toFilter = useRef(false);
  useEffect(() => {
    if (!onlyUnused || !toFilter.current) return;
    toFilter.current = false;
    tableArea.current?.querySelector<HTMLElement>(`[aria-label="${USED_BY}"]`)?.focus();
  }, [onlyUnused]);

  return (
    <div>
      <PageHeader
        title="Files"
        description={`Files ${admin ? "" : "your teams "}uploaded to ${APP_NAME}. Each is loaded into a table and becomes one or more layers.`}
        actions={uploadButton}
      />
      <FilesTabs current="uploads" />
      <UnusedNote
        storage={storage}
        shown={onlyUnused ? data : undefined}
        onShow={() => {
          toFilter.current = true;
          table.update({ filters: { [UNUSED]: "true" } });
        }}
      />
      {error && !data ? (
        <Alert title="The uploads could not be loaded">{error.message}</Alert>
      ) : (
        // The wrapper finds the filter, which "Show these files" hands the focus to.
        <div ref={tableArea}>
          <DataTable
            noMatchesText={
              onlyUnused && !table.view.q && !table.view.filters.status
                ? {
                    title: "No file is unused",
                    body: "Every stored file is used by a layer or a job, or is an earlier file of a layer.",
                  }
                : undefined
            }
            id="uploads"
            label="Uploads"
            mode="server"
            table={table}
            columns={columns}
            rows={data?.uploads}
            total={data?.total}
            getRowId={(upload) => upload.id}
            rowLabel={(upload) => upload.filename}
            filters={FILTERS}
            selectable
            bulkActions={(selected, clear) => (
              <UploadsBulkActions selected={selected} clear={clear} />
            )}
            searchPlaceholder="Search file names"
            skeletonColumns={7}
            empty={
              <EmptyState title="No uploads yet" action={uploadButton}>
                {uploadButton
                  ? "Upload map data, a table with coordinates, or an aerial or satellite image."
                  : NEEDS_TEAM}
              </EmptyState>
            }
          />
        </div>
      )}
      {asked?.kind === "delete" && (
        <DeleteUploadDialog
          key={asked.upload.id}
          upload={asked.upload}
          onClose={() => setAsked(null)}
        />
      )}
      {asked?.kind === "abort" && (
        <AbortUploadDialog
          key={asked.upload.id}
          upload={asked.upload}
          onClose={() => setAsked(null)}
        />
      )}
    </div>
  );
}

/** The files listed while the list shows unused ones only: how many, what they hold, whose room. */
function listedText({ total, totalSize, ownSize }: UploadsAnswer, storage: MyStorage | undefined) {
  if (total === undefined || totalSize === undefined || total === 0) return null;
  const one = total === 1;
  const them = one ? "it" : "them";
  const own = ownSize ?? totalSize;
  const found = `${fileCount(total)} that no layer uses ${one ? "is" : "are"} listed`;
  if (own >= totalSize) {
    // All the person's own. The line above has just said the same figure: not twice.
    const size =
      storage?.unused === totalSize ? "" : `, ${formatBytes(totalSize)}${one ? "" : " in all"}`;
    return `${found}${size}. Deleting ${them} makes room.`;
  }
  const size = `${found}, ${formatBytes(totalSize)}${one ? "" : " in all"}`;
  return own === 0
    ? `${size}. None of it counts for you: deleting ${them} makes room for the ${one ? "person" : "people"} who uploaded ${them}.`
    : // The line above has just said the person's own figure: not twice.
      storage?.unused === own
      ? `${size}. Part of it counts for the people who uploaded those files, not for you.`
      : `${size}; ${formatBytes(own)} of it counts for you. Deleting the others makes room for the people who uploaded them.`;
}

/**
 * How much of their storage the person holds in files that no layer uses, and, while
 * the list shows such files only, how many there are, what they hold and whose room
 * they take (D-258). Where such files are deleted after some days, it says so.
 */
function UnusedNote({
  storage,
  shown,
  onShow,
}: {
  storage: MyStorage | undefined;
  shown: UploadsAnswer | undefined;
  onShow: () => void;
}) {
  const mine =
    storage === undefined
      ? null
      : storage.limit === null
        ? storage.unused > 0
          ? `Files that no layer uses hold ${formatBytes(storage.unused)} of what you store.`
          : null
        : `You use ${formatBytes(storage.used)} of ${formatBytes(storage.limit)}${
            storage.unused > 0
              ? `; ${formatBytes(storage.unused)} of it is files that no layer uses`
              : ""
          }.`;
  const listed = shown ? listedText(shown, storage) : null;
  const expiry = expiryText(storage);
  if (!mine && !listed && !expiry) return null;
  return (
    <div className="mb-4 space-y-1 text-sm text-neutral-600">
      {mine && (
        <p>
          {mine}{" "}
          {!shown && storage !== undefined && storage.unused > 0 && (
            <Button variant="ghost" className="px-2 py-0.5" onClick={onShow}>
              Show these files
            </Button>
          )}
        </p>
      )}
      {listed && <p>{listed}</p>}
      {expiry && <p>{expiry}</p>}
    </div>
  );
}

function AbortUploadDialog({ upload, onClose }: { upload: Upload; onClose: () => void }) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);

  async function abort() {
    setBusy(true);
    try {
      await api(`/api/uploads/${encodeURIComponent(upload.id)}/abort`, { method: "POST" });
      toast.success(`The upload of ${upload.filename} was aborted.`);
    } catch (caught) {
      toast.error(
        caught instanceof ApiError ? caught.message : "Something went wrong. Try again.",
        "The upload could not be aborted",
      );
    }
    onClose();
    void mutate(showsUploads);
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Abort “${upload.filename}”?`}
      confirmLabel="Abort upload"
      tone="danger"
      busy={busy}
      onConfirm={() => void abort()}
    >
      <p>What was sent so far is discarded.</p>
    </ConfirmDialog>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 text-neutral-900">{children}</dd>
    </div>
  );
}

const detailRefreshInterval = (data: UploadDetail | undefined) =>
  data && (isUploadActive(data.upload) || data.jobs.some(isJobActive)) ? POLL_MS : 0;

/** Asks, then deletes the stored file and its record; `onDeleted` once that is done. */
function DeleteUploadDialog({
  upload,
  onClose,
  onDeleted,
}: {
  upload: ShownUpload;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = `/api/uploads/${encodeURIComponent(upload.id)}`;

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api<void>(key, { method: "DELETE" });
      toast.success(`${upload.filename} was deleted.`);
      onClose();
      onDeleted?.();
      // Not the upload's own key: it would only answer 404.
      void mutate((item) => showsUploads(item) && item !== key);
    } catch (caught) {
      setError(caught);
      setBusy(false);
      // It may be in use since the page loaded: show what uses it now.
      void mutate((item) => typeof item === "string" && item.startsWith("/api/uploads"));
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Delete “${upload.filename}”?`}
      confirmLabel="Delete upload"
      tone="danger"
      busy={busy}
      onConfirm={() => void remove()}
    >
      <p>
        The stored file ({formatBytes(upload.size)}) and its record are deleted. This cannot be
        undone.
      </p>
      {upload.status !== "aborted" && (
        <p className="mt-3">Its jobs stay in the jobs list, but can no longer be retried.</p>
      )}
      <EarlierWarning uploads={[upload]} />
      <NotMine uploads={[upload]} />
      {error !== null && (
        <div className="mt-3">
          <Alert>
            <UploadDeleteError error={error} />
          </Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}

/** Files › Uploads › one upload: the file, its jobs and the layers made from it. */
export function UploadDetailPage({ id }: { id: string }) {
  const [asking, setAsking] = useState(false);
  const [, navigate] = useLocation();
  const canAdminister = can(useCurrentUser(), "administer");
  const { data, error, isLoading } = usePolledSWR<UploadDetail>(
    `/api/uploads/${encodeURIComponent(id)}`,
    detailRefreshInterval,
    { livePollMs: LOOSE_POLL_MS },
  );

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading upload" />
      </div>
    );
  }
  if (error?.status === 404) {
    return (
      <EmptyState
        title="Upload not found"
        action={
          <Link href="/files/uploads" className="text-sm text-link hover:underline">
            Back to uploads
          </Link>
        }
      >
        It may have been deleted, or the link is wrong.
      </EmptyState>
    );
  }
  if (!data) {
    return <Alert title="The upload could not be loaded">{error?.message ?? NO_DATA}</Alert>;
  }
  const { upload, jobs, layers } = data;
  const block = deleteBlock(upload);
  const unread = upload.status === "failed" ? jobs.find(needsSystem) : undefined;
  return (
    <div>
      <PageHeader
        title={upload.filename}
        breadcrumbs={[
          { label: "Files", href: "/files" },
          { label: "Uploads", href: "/files/uploads" },
          { label: upload.filename },
        ]}
        badges={<UploadStatusBadge status={upload.status} />}
        actions={
          upload.canDownload ? (
            <ButtonAnchor href={downloadHref(upload)}>
              <LuDownload className="size-4" aria-hidden />
              Download
            </ButtonAnchor>
          ) : undefined
        }
        menu={[
          {
            label: "Delete upload",
            danger: true,
            icon: <LuTrash2 className="size-4" aria-hidden />,
            onSelect: () => setAsking(true),
            ...(block && { disabled: true, hint: block }),
          },
        ]}
      />
      {asking && (
        <DeleteUploadDialog
          upload={upload}
          onClose={() => setAsking(false)}
          onDeleted={() => navigate("/files/uploads")}
        />
      )}
      <div className="space-y-6">
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="File">
            <dl className="divide-y divide-neutral-100 text-sm">
              <Row label="Size">{formatBytes(upload.size)}</Row>
              <Row label="Type">
                <span className="font-mono text-xs">{upload.contentType}</span>
              </Row>
              <Row label="Team">{upload.team?.name ?? "None: only admins see it"}</Row>
              {upload.uploadedBy?.name && <Row label="Uploaded by">{upload.uploadedBy.name}</Row>}
              <Row label="Uploaded">
                <Time iso={upload.createdAt} />
              </Row>
              <Row label="Updated">
                <Time iso={upload.updatedAt} />
              </Row>
            </dl>
            {upload.error && (
              <div className="mt-4">
                <Alert title="Error">
                  <p className="break-words whitespace-pre-wrap">{upload.error}</p>
                </Alert>
              </div>
            )}
            {unread && (
              <div className="mt-4 min-h-32">
                <Suspense>
                  <LoadWithSystem job={unread} />
                </Suspense>
              </div>
            )}
          </Card>
          <Card title="Layers">
            {layers.length === 0 && upload.earlierOf ? (
              <p className="text-sm text-neutral-600">
                No layer uses this file now. It is an earlier file of{" "}
                <EarlierLayer upload={upload} />, whose data was replaced since.{" "}
                {upload.earlierOf.deletedAfter ? (
                  new Date(upload.earlierOf.deletedAfter).getTime() <= Date.now() ? (
                    "It is deleted at the next clean-up."
                  ) : (
                    <>
                      It is deleted after <Time iso={upload.earlierOf.deletedAfter} />.
                    </>
                  )
                ) : (
                  `${APP_NAME} keeps it as the file before the present one, while the layer is there.`
                )}
              </p>
            ) : layers.length === 0 ? (
              <p className="text-sm text-neutral-500">
                {upload.status === "done"
                  ? canAdminister
                    ? "The layers made from this file have been deleted."
                    : "No layer you can open uses this file."
                  : "Layers appear here once the file has been loaded."}
              </p>
            ) : (
              <ul className="space-y-1 text-sm">
                {layers.map((layer) => (
                  <li key={layer.id}>
                    <Link href={`/layers/${layer.id}`} className="text-link hover:underline">
                      {layer.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <section aria-labelledby="upload-jobs">
          <h2 id="upload-jobs" className="mb-3 text-base font-semibold text-neutral-900">
            Jobs
          </h2>
          {jobs.length === 0 ? (
            <p className="text-sm text-neutral-500">No jobs for this upload yet.</p>
          ) : (
            <JobsTable jobs={jobs} caption="Jobs for this upload" />
          )}
        </section>
      </div>
    </div>
  );
}
