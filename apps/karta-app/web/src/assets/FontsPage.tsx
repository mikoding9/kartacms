/**
 * Assets › Fonts: the bundled fonts and uploaded TTF/OTF fonts (D-064). An
 * upload starts a glyph_build job; the font's name comes from the file once
 * built. The list polls while a font is pending or its build is running.
 * D-198: each font shows a sample, of a text the admin may type.
 */
import { type ChangeEvent, useDeferredValue, useRef, useState } from "react";
import { LuTrash2, LuUpload } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { excerpt, isJobActive, LOOSE_POLL_MS, POLL_MS, usePolledSWR } from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Basemap, Font, Job } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { SearchBox } from "../ui/DataTable.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  Spinner,
  TextField,
  Tooltip,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { FontSample } from "./FontSample.tsx";
import { deviceCharacters } from "./glyphs.ts";

export const MAX_FONT_BYTES = 20 * 1024 * 1024;
const LIST = "/api/fonts";
/** With more fonts than this, there is a search box. */
const SEARCH_AFTER = 8;
/** Accents, a slash and figures: what place names ask of a font. */
const SAMPLE_TEXT = "Jakarta, São Paulo, Kraków, Ærø 123";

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

const fontLabel = (font: Font) => font.name ?? font.filename ?? "Unnamed font";

export function FontsPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const { data, error, mutate } = usePolledSWR<{ fonts: Font[] }>(LIST, fontsRefreshInterval, {
    livePollMs: LOOSE_POLL_MS,
  });
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [toDelete, setToDelete] = useState<Font | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [typed, setTyped] = useState("");
  const text = useDeferredValue(typed.trim() || SAMPLE_TEXT);
  const device = deviceCharacters(text).join(" ");

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length === 0) return;
    setUploading(true);
    const sent: string[] = [];
    // One after the other: a failure of one is said, and the others go on.
    for (const file of files) {
      const problem = checkFontFile(file);
      if (problem) {
        toast.error(problem, file.name);
        continue;
      }
      const form = new FormData();
      form.append("file", file, file.name);
      try {
        await api<{ font: Font; job: Job }>(LIST, { method: "POST", body: form });
        sent.push(file.name);
      } catch (caught) {
        toast.error(toMessage(caught), file.name);
      }
    }
    if (sent.length > 0) {
      await mutate();
      toast.success(
        sent.length === 1
          ? `${sent[0]} was uploaded. The font can be used once it is built.`
          : `${sent.length} fonts were uploaded. Each can be used once it is built.`,
      );
    }
    setUploading(false);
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

  const fonts = data?.fonts;
  const wanted = search.trim().toLowerCase();
  const shown = fonts?.filter((font) =>
    `${font.name ?? ""} ${font.filename ?? ""}`.toLowerCase().includes(wanted),
  );

  return (
    <div>
      <PageHeader
        title="Fonts"
        description={`Fonts for the labels of your layers. Some come with ${APP_NAME}; add your own as TrueType or OpenType files.`}
        actions={
          canAdminister ? (
            <>
              <input
                ref={input}
                type="file"
                multiple
                accept=".ttf,.otf,font/ttf,font/otf"
                className="hidden"
                aria-label="Font files"
                onChange={upload}
              />
              <Button variant="primary" busy={uploading} onClick={() => input.current?.click()}>
                {!uploading && <LuUpload className="size-4" aria-hidden />}
                Upload fonts
              </Button>
            </>
          ) : undefined
        }
      />
      {error && !data ? (
        <Alert title="The fonts could not be loaded">{error.message}</Alert>
      ) : !fonts || !shown ? (
        <Spinner label="Loading fonts" />
      ) : (
        <div className="space-y-5">
          <BasemapNote />
          <div className="flex flex-wrap items-end gap-4">
            <TextField
              label="Try your own text"
              value={typed}
              maxLength={60}
              placeholder={SAMPLE_TEXT}
              className="w-full sm:w-96"
              onChange={(event) => setTyped(event.target.value)}
            />
            {fonts.length > SEARCH_AFTER && (
              <SearchBox
                value={search}
                label="Search fonts"
                placeholder="Search fonts"
                onChange={setSearch}
              />
            )}
          </div>
          {device && (
            <p className="text-xs text-neutral-600">
              Maps draw these in the reader's own font, whichever font you choose: {device}
            </p>
          )}
          {fonts.length === 0 ? (
            <EmptyState title="No fonts" />
          ) : shown.length === 0 ? (
            <p className="text-sm text-neutral-500">No font matches “{search.trim()}”.</p>
          ) : (
            <ul
              aria-label="Fonts"
              className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 bg-surface"
            >
              {shown.map((font) => (
                <FontRow
                  key={font.id ?? `bundled-${font.name}`}
                  font={font}
                  text={text}
                  onDelete={
                    canAdminister && !font.builtIn && font.id
                      ? () => {
                          setDeleteError(null);
                          setToDelete(font);
                        }
                      : undefined
                  }
                />
              ))}
            </ul>
          )}
        </div>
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

/** A font that shows nowhere is a puzzle: a vector basemap's fonts are the map's (D-028). */
function BasemapNote() {
  const { data } = useSWR<{ basemaps: Basemap[] }>("/api/basemaps");
  const standard = data?.basemaps.find((basemap) => basemap.isDefault);
  return (
    <Alert tone="info" title="A vector basemap brings its own fonts">
      Labels use the fonts here on maps with a raster basemap, or none.
      {standard?.type === "vector_style" &&
        ` Your default basemap, ${standard.name}, is a vector one.`}
    </Alert>
  );
}

function FontRow({
  font,
  text,
  onDelete,
}: {
  font: Font;
  text: string;
  onDelete: (() => void) | undefined;
}) {
  const label = fontLabel(font);
  return (
    <li
      aria-label={label}
      className="grid grid-cols-[minmax(0,1fr)_2.25rem] items-center gap-x-4 gap-y-2 px-4 py-3 md:grid-cols-[14rem_minmax(0,1fr)_2.25rem]"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium [overflow-wrap:anywhere] text-neutral-900">{label}</p>
        {font.filename && font.name && (
          <p className="truncate font-mono text-xs text-neutral-500" title={font.filename}>
            {font.filename}
          </p>
        )}
      </div>
      <div className="col-span-2 row-start-2 min-w-0 md:col-span-1 md:row-start-1 md:col-start-2">
        {font.status === "ready" && font.name ? (
          <FontSample font={font.name} text={text} />
        ) : (
          <>
            <BuildState font={font} />
            {font.status === "failed" && font.error && (
              <p className="mt-1 text-xs text-red-700">{excerpt(font.error, 400)}</p>
            )}
          </>
        )}
      </div>
      {onDelete && (
        <Tooltip label="Delete">
          <Button
            variant="ghost"
            className="col-start-2 row-start-1 md:col-start-3"
            aria-label={`Delete ${label}`}
            onClick={onDelete}
          >
            <LuTrash2 className="size-4" aria-hidden />
          </Button>
        </Tooltip>
      )}
    </li>
  );
}

/** While a font can't be used: being built, or failed, leading to the job. */
function BuildState({ font }: { font: Font }) {
  const badge =
    font.status === "failed" ? (
      <Badge tone="red">Failed</Badge>
    ) : (
      <Badge tone="blue">Building</Badge>
    );
  if (!font.job) return badge;
  return (
    <Link
      href={`/jobs/${font.job.id}`}
      aria-label={`Build job of ${fontLabel(font)}`}
      className="inline-flex"
    >
      {badge}
    </Link>
  );
}
