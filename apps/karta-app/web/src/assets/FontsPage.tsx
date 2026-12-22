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
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Card } from "../layers/shared.tsx";
import { Alert, Badge, Button, ConfirmDialog, PageHeader, Spinner, Tooltip } from "../ui/index.tsx";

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

const fontLabel = (font: Font) => font.name ?? font.filename ?? "Unnamed font";

export function FontsPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const { data, error, isLoading, mutate } = usePolledSWR<{ fonts: Font[] }>(
    LIST,
    fontsRefreshInterval,
  );
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [toDelete, setToDelete] = useState<Font | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const problem = checkFontFile(file);
    if (problem) {
      setNotice({ tone: "error", text: problem });
      return;
    }
    const form = new FormData();
    form.append("file", file, file.name);
    setUploading(true);
    setNotice(null);
    try {
      await api<{ font: Font; job: Job }>(LIST, { method: "POST", body: form });
      await mutate();
      setNotice({
        tone: "success",
        text: `${file.name} was uploaded. Its glyphs are being built; the font can be used once it is ready.`,
      });
    } catch (caught) {
      setNotice({ tone: "error", text: toMessage(caught) });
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

  return (
    <div>
      <PageHeader
        title="Fonts"
        description="Fonts for labels. The bundled fonts are always there; uploaded fonts are built into glyphs first. A vector basemap keeps its own fonts."
        actions={
          isAdmin ? (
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
      {notice && (
        <div className="mb-4">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading fonts" />
        </div>
      ) : error || !data ? (
        <Alert title="The fonts could not be loaded">{error?.message ?? "No data received."}</Alert>
      ) : (
        <Card>
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Fonts</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Name
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Source
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Status
                </th>
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data.fonts.map((font) => (
                <tr key={font.id ?? `bundled-${font.name}`} className="align-top">
                  <td className="py-2 pr-3 font-medium text-neutral-900">
                    {font.name ?? <span className="text-neutral-500">Name known once built</span>}
                  </td>
                  <td className="py-2 pr-3 text-neutral-700">
                    {font.builtIn ? (
                      "Bundled"
                    ) : (
                      <>
                        Uploaded{" "}
                        {font.filename && (
                          <span className="font-mono text-xs">{font.filename}</span>
                        )}
                      </>
                    )}
                  </td>
                  <td className="py-2 pr-3">
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge tone={STATUS[font.status]?.tone ?? "gray"}>
                        {STATUS[font.status]?.label ?? font.status}
                      </Badge>
                      {font.job && (
                        <Link
                          href={`/activity/jobs/${font.job.id}`}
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
                  </td>
                  <td className="py-2 text-right">
                    {isAdmin && !font.builtIn && font.id && (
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
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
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
