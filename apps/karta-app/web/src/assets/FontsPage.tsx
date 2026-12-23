/**
 * Assets › Fonts: the bundled fonts and uploaded TTF/OTF fonts (D-064). An
 * upload starts a glyph_build job; the font's name comes from the file once
 * built. The list polls while a font is pending or its build is running.
 */
import { type ChangeEvent, useRef, useState } from "react";
import { LuTrash2, LuUpload } from "react-icons/lu";
import { Link } from "wouter";
import {
  excerpt,
  isJobActive,
  JobStatusBadge,
  POLL_MS,
  usePolledSWR,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Font, Job } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  type TableFilter,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";

export const MAX_FONT_BYTES = 20 * 1024 * 1024;
const LIST = "/api/fonts";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function fontsRefreshInterval(data: { fonts: Font[] } | undefined): number {
  return data?.fonts.some(
    (font) => font.status === "pending" || (font.job !== null && isJobActive(font.job)),
  )
    ? POLL_MS
    : 0;
}

export function checkFontFile(file: File): string | null {
  if (!/\.(ttf|otf)$/i.test(file.name)) return "Choose a TrueType (.ttf) or OpenType (.otf) font.";
  if (file.size > MAX_FONT_BYTES) return "Fonts are at most 20 MB.";
  return null;
}

const STATUS: Record<Font["status"], { label: string; tone: "green" | "blue" | "red" }> = {
  ready: { label: "Ready", tone: "green" },
  pending: { label: "Building", tone: "blue" },
  failed: { label: "Failed", tone: "red" },
};

const FONT_FILTERS: TableFilter<Font>[] = [
  {
    id: "source",
    label: "Source",
    options: [
      { value: "bundled", label: "Bundled" },
      { value: "uploaded", label: "Uploaded" },
    ],
    value: (font) => (font.builtIn ? "bundled" : "uploaded"),
  },
  {
    id: "status",
    label: "Status",
    options: Object.entries(STATUS).map(([value, { label }]) => ({ value, label })),
    value: (font) => font.status,
  },
];

const fontLabel = (font: Font) => font.name ?? font.filename ?? "Unnamed font";

export function FontsPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const { data, error, mutate } = usePolledSWR<{ fonts: Font[] }>(LIST, fontsRefreshInterval);
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [toDelete, setToDelete] = useState<Font | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const table = useTableView({ sort: "", filters: ["source", "status"] });

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const problem = checkFontFile(file);
    if (problem) {
      toast.error(problem);
      return;
    }
    const form = new FormData();
    form.append("file", file, file.name);
    setUploading(true);
    try {
      await api<{ font: Font; job: Job }>(LIST, { method: "POST", body: form });
      await mutate();
      toast.success(
        `${file.name} was uploaded. Its glyphs are being built; the font can be used once it is ready.`,
      );
    } catch (caught) {
      toast.error(toMessage(caught));
    } finally {
      setUploading(false);
    }
  }

  async function remove() {
    if (!toDelete?.id) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api<void>(`${LIST}/${toDelete.id}`, { method: "DELETE" });
      await mutate();
      setToDelete(null);
    } catch (caught) {
      setDeleteError(toMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  const columns: TableColumn<Font>[] = [
    {
      id: "name",
      header: "Name",
      accessorFn: (font) => (font.name ?? "").toLowerCase(),
      enableSorting: true,
      enableHiding: false,
      meta: { className: "font-medium text-neutral-900 align-top" },
      cell: ({ row: { original: font } }) =>
        font.name ?? <span className="text-neutral-500">Name known once built</span>,
    },
    {
      id: "source",
      header: "Source",
      accessorFn: (font) => (font.builtIn ? "bundled" : "uploaded"),
      enableSorting: true,
      meta: { className: "text-neutral-700 align-top" },
      cell: ({ row: { original: font } }) =>
        font.builtIn ? (
          "Bundled"
        ) : (
          <>
            Uploaded {font.filename && <span className="font-mono text-xs">{font.filename}</span>}
          </>
        ),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (font) => font.status,
      enableSorting: true,
      meta: { className: "align-top" },
      cell: ({ row: { original: font } }) => (
        <>
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={STATUS[font.status]?.tone ?? "gray"}>
              {STATUS[font.status]?.label ?? font.status}
            </Badge>
            {font.job && (
              <Link
                href={`/jobs/${font.job.id}`}
                aria-label={`Build job of ${fontLabel(font)}`}
                className="inline-flex"
              >
                <JobStatusBadge status={font.job.status} />
              </Link>
            )}
          </span>
          {font.status === "failed" && font.error && (
            <p className="mt-1 text-xs text-red-700">{excerpt(font.error, 160)}</p>
          )}
        </>
      ),
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableHiding: false,
      meta: { className: "text-right align-top" },
      cell: ({ row: { original: font } }) =>
        canAdminister &&
        !font.builtIn &&
        font.id && (
          <Tooltip label="Delete">
            <Button
              variant="ghost"
              aria-label={`Delete ${fontLabel(font)}`}
              onClick={() => {
                setDeleteError(null);
                setToDelete(font);
              }}
            >
              <LuTrash2 className="size-4" aria-hidden />
            </Button>
          </Tooltip>
        ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Fonts"
        description="Fonts for labels. The bundled fonts are always there; uploaded fonts are built into glyphs first. A vector basemap keeps its own fonts."
        actions={
          canAdminister ? (
            <>
              <input
                ref={input}
                type="file"
                accept=".ttf,.otf,font/ttf,font/otf"
                className="hidden"
                aria-label="Font file"
                onChange={upload}
              />
              <Button variant="primary" busy={uploading} onClick={() => input.current?.click()}>
                {!uploading && <LuUpload className="size-4" aria-hidden />}
                Upload font
              </Button>
            </>
          ) : undefined
        }
      />
      {error && !data ? (
        <Alert title="The fonts could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="fonts"
          label="Fonts"
          mode="client"
          table={table}
          columns={columns}
          rows={data?.fonts}
          getRowId={(font) => font.id ?? `bundled-${font.name}`}
          filters={FONT_FILTERS}
          searchPlaceholder="Search fonts"
          searchText={(font) => `${font.name ?? ""} ${font.filename ?? ""}`}
          skeletonColumns={4}
          empty={<EmptyState title="No fonts" />}
        />
      )}
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && !deleting && setToDelete(null)}
        title={`Delete “${toDelete ? fontLabel(toDelete) : ""}”?`}
        confirmLabel="Delete font"
        tone="danger"
        busy={deleting}
        onConfirm={remove}
      >
        <p>Labels that use this font fall back to the next font in their stack, or show no text.</p>
        {deleteError && (
          <div className="mt-3">
            <Alert>{deleteError}</Alert>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
