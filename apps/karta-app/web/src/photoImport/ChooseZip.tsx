/**
 * The first step of an import (D-190): choose a zip and send it. The page stays open
 * while it is sent; leaving asks first, and ends it.
 */
import { type DragEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import { LuFileArchive } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError } from "../api/client.ts";
import type { ItemPage, Layer, UploadSettings } from "../api/types.ts";
import { type AttachmentSettings, SETTINGS_KEY } from "../attachments/files.ts";
import { APP_NAME } from "../brand/name.ts";
import { layerAudience } from "../layers/attachmentSummary.ts";
import { cx } from "../layers/shared.tsx";
import { Alert, Button, ProgressBar, Spinner } from "../ui/index.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { formatBytes, isAbortError, type UploadProgress } from "../uploads/uploadFile.ts";
import { importPage, importsKey } from "./api.ts";
import { importMessage } from "./messages.ts";
import { Step } from "./parts.tsx";
import { sendZip, zipProblem } from "./sendZip.ts";
import type { PhotoImport } from "./types.ts";

/** What the server takes in one zip (D-190). */
const MAX_FILES = 10_000;

interface Sending {
  file: File;
  progress: UploadProgress;
  cancelling: boolean;
}

export function ChooseZip({
  layer,
  active,
  headingRef,
  onSent,
}: {
  layer: Layer;
  /** An import that isn't over yet: only one at a time. */
  active: PhotoImport | undefined;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSent: (sent: PhotoImport) => void;
}) {
  const { mutate } = useSWRConfig();
  const uploads = useSWR<UploadSettings, ApiError>("/api/uploads/settings");
  const limits = useSWR<AttachmentSettings, ApiError>(SETTINGS_KEY);
  // The fingerprint of the layer's data comes with its features.
  const items = useSWR<ItemPage, ApiError>(
    `/api/layers/${encodeURIComponent(layer.id)}/items?limit=1`,
  );
  const [file, setFile] = useState<File | null>(null);
  const [sending, setSending] = useState<Sending | null>(null);
  const [notice, setNotice] = useState<{ title?: string; text: string; error: boolean } | null>(
    null,
  );
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const helpId = useId();

  useEffect(() => () => controller.current?.abort(), []);
  const guard = useUnsavedChangesGuard(
    sending !== null,
    "The zip is still being sent. If you leave now, you have to send it again. Nothing has been added yet.",
    "Stop sending the zip?",
  );

  const settings = uploads.data;
  const data = items.data?.data;

  function choose(files: ArrayLike<File>) {
    const picked = files[0];
    if (!picked || !settings) return;
    const problem =
      files.length > 1
        ? "Put the photos in one zip first: select them on your computer, right-click, and choose Compress."
        : zipProblem(picked, settings.maxBytes);
    setNotice(problem ? { title: "Choose a zip", text: problem, error: true } : null);
    setFile(problem ? null : picked);
    // Picking the same file again must fire `change` again.
    if (inputRef.current) inputRef.current.value = "";
  }

  async function send(zip: File, fingerprint: string) {
    const abort = new AbortController();
    controller.current = abort;
    setNotice(null);
    setSending({ file: zip, progress: { loaded: 0, total: zip.size }, cancelling: false });
    try {
      const sent = await sendZip(layer.id, fingerprint, zip, {
        signal: abort.signal,
        onProgress: (progress) => setSending((current) => current && { ...current, progress }),
      });
      void mutate(importsKey(layer.id));
      setSending(null);
      onSent(sent);
    } catch (caught) {
      setSending(null);
      void mutate(importsKey(layer.id));
      if (isAbortError(caught)) {
        setNotice({ text: "Cancelled. Nothing was added.", error: false });
        return;
      }
      if (caught instanceof ApiError && caught.code === "import_active") {
        const id = caught.details.importId;
        if (typeof id === "string") {
          setElsewhere(id);
          return;
        }
      }
      setNotice({
        title: "The zip could not be sent",
        text: importMessage(caught),
        error: true,
      });
    } finally {
      controller.current = null;
    }
  }

  function onDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    choose(event.dataTransfer.files);
  }

  if (sending) {
    const { progress, cancelling } = sending;
    const all = progress.total > 0 && progress.loaded >= progress.total;
    return (
      <Step step={0} title={cancelling ? "Cancelling…" : "Sending the zip"} headingRef={headingRef}>
        <div className="space-y-3">
          <p className="text-sm text-neutral-800">
            <span className="font-medium break-all">{sending.file.name}</span>. Keep this page open
            until it is sent. Nothing is added yet.
          </p>
          <ProgressBar
            value={progress.total > 0 ? progress.loaded / progress.total : null}
            label="Sending the zip"
            valueText={`${formatBytes(progress.loaded)} of ${formatBytes(progress.total)}`}
          />
          <p role="status" className="text-sm text-neutral-600">
            {all && !cancelling ? "It is there. One moment…" : ""}
          </p>
          <div className="flex justify-end">
            <Button
              busy={cancelling}
              onClick={() => {
                setSending({ ...sending, cancelling: true });
                controller.current?.abort();
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
        {guard.dialog}
      </Step>
    );
  }

  const openId = active?.id ?? elsewhere;
  if (openId !== null) {
    return (
      <Alert tone="info" title="An import of this layer isn't over yet">
        <p>Only one can go on at a time. Finish it or cancel it, then add more photos.</p>
        <Link href={importPage(layer.id, openId)} className="mt-1 inline-block underline">
          Open it
        </Link>
      </Alert>
    );
  }

  const failed = uploads.error ?? items.error;
  if (!settings || !items.data) {
    return (
      <Step step={0} title="Choose a zip with your photos" headingRef={headingRef}>
        {failed ? (
          <Alert title="This could not be loaded">
            <p>{failed.message}</p>
            <Button
              className="mt-2"
              onClick={() => {
                void uploads.mutate();
                void items.mutate();
              }}
            >
              Try again
            </Button>
          </Alert>
        ) : (
          <Spinner label="Loading" />
        )}
      </Step>
    );
  }
  if (items.data.rows.length === 0) {
    return (
      <Alert tone="info" title="This layer has no features yet">
        <p>Photos are added to features, so add those first.</p>
        <Link href={`/layers/${layer.id}/data`} className="mt-1 inline-block underline">
          Open the layer's data
        </Link>
      </Alert>
    );
  }

  const limit = limits.data;
  return (
    <Step step={0} title="Choose a zip with your photos" headingRef={headingRef}>
      <div className="space-y-5">
        <NameExamples />

        <label
          htmlFor={inputId}
          onDragEnter={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          data-testid="drop-zone"
          className={cx(
            "flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed p-6 text-center",
            "focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary-600",
            dragging
              ? "border-primary-600 bg-primary-50"
              : "border-neutral-300 hover:border-neutral-400",
          )}
        >
          <LuFileArchive className="size-8 text-neutral-400" aria-hidden />
          <span className="text-sm font-medium text-neutral-900">
            Drop a zip here, or <span className="link-inline">choose one</span>
          </span>
          <span id={helpId} className="text-xs text-neutral-500">
            Up to {formatBytes(settings.maxBytes)} and {MAX_FILES.toLocaleString()} files. Folders
            in it are fine.
          </span>
          <input
            ref={inputRef}
            id={inputId}
            type="file"
            accept=".zip"
            aria-label="Choose a zip"
            aria-describedby={helpId}
            className="sr-only"
            onChange={(event) => choose(event.target.files ?? [])}
          />
        </label>

        {notice &&
          (notice.error ? (
            <Alert {...(notice.title ? { title: notice.title } : {})}>{notice.text}</Alert>
          ) : (
            <Alert tone="info">{notice.text}</Alert>
          ))}

        <ul className="list-disc space-y-1 pl-5 text-sm text-neutral-700">
          <li>
            JPEG, PNG and WebP photos, and PDFs
            {limit &&
              `, up to ${formatBytes(limit.maxBytes)} each and at most ${limit.perFeature.toLocaleString()} for a feature`}
            . Save iPhone photos (HEIC) as JPEG first.
          </li>
          <li>
            {layer.attachments?.private
              ? "Only signed-in people who can read this layer will see them."
              : layerAudience(layer)}
          </li>
          <li>Replacing the layer's file later removes them.</li>
        </ul>

        {file && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-neutral-200 p-3">
            <p className="min-w-0 text-sm">
              <span className="font-medium break-all text-neutral-900">{file.name}</span>{" "}
              <span className="text-neutral-500">{formatBytes(file.size)}</span>
              <span className="block text-neutral-600">
                You see what goes where before anything is added.
              </span>
            </p>
            <div className="flex gap-2">
              <Button onClick={() => setFile(null)}>Remove</Button>
              <Button
                variant="primary"
                disabled={data === undefined}
                onClick={() => data !== undefined && void send(file, data)}
              >
                Send and check
              </Button>
            </div>
          </div>
        )}
        {file && data === undefined && (
          <Alert title="The zip can't be sent">
            The layer's data could not be identified. Reload the page and try again.
          </Alert>
        )}
      </div>
    </Step>
  );
}

const CELL = "px-3 py-1.5 text-left align-top break-words";

/** How files find their features, by example: the two ways, without naming them. */
function NameExamples() {
  return (
    <div>
      <p className="mb-3 text-sm text-neutral-700">
        {APP_NAME} finds the feature for each photo by its name. Either of these works:
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        <ExampleTable
          title="The photo is named after the feature"
          head={["Photo", "Code of the feature"]}
          rows={[
            ["A-12.jpg", "A-12"],
            ["A-12_1.jpg", "A-12"],
            ["A-12/front.jpg", "A-12"],
          ]}
        />
        <ExampleTable
          title="The feature lists its photos"
          head={["Photo", "Photos of the feature"]}
          rows={[
            ["IMG_1234.jpg", "IMG_1234.jpg"],
            ["IMG_1240.jpg", "IMG_1240.jpg, IMG_1241.jpg"],
          ]}
        />
      </div>
    </div>
  );
}

function ExampleTable({
  title,
  head,
  rows,
}: {
  title: string;
  head: [string, string];
  rows: [string, string][];
}) {
  return (
    <div className="rounded-md border border-neutral-200">
      <table className="w-full table-fixed text-sm">
        <caption className="px-3 pt-2 pb-1 text-left font-medium text-neutral-900">{title}</caption>
        <thead className="text-xs text-neutral-600">
          <tr>
            {head.map((label) => (
              <th key={label} scope="col" className={cx(CELL, "font-medium")}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100 text-neutral-800">
          {rows.map(([photo, value]) => (
            <tr key={photo}>
              <td className={CELL}>{photo}</td>
              <td className={CELL}>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
