/** Add layer › Upload a file: pick or drop a file, send it to storage, then follow its job. */
import { type DragEvent, useEffect, useId, useRef, useState } from "react";
import { LuFileUp } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { useLocation } from "wouter";
import { ApiError } from "../api/client.ts";
import type { UploadSettings } from "../api/types.ts";
import { Card, cx } from "../layers/shared.tsx";
import { Alert, Button, ProgressBar, Spinner } from "../ui/index.tsx";
import {
  checkFile,
  formatBytes,
  isAbortError,
  StorageError,
  type UploadProgress,
  uploadFile,
} from "./uploadFile.ts";

type State =
  | { phase: "idle"; notice?: { tone: "error" | "info"; title?: string; text: string } }
  | { phase: "ready"; file: File }
  | { phase: "uploading"; file: File; progress: UploadProgress; cancelling: boolean };

export function UploadPanel() {
  const settings = useSWR<UploadSettings, ApiError>("/api/uploads/settings");

  if (settings.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading upload settings" />
      </div>
    );
  }
  if (!settings.data) {
    return (
      <Alert title="Uploads are not available">
        {settings.error?.message ?? "No settings received."}
      </Alert>
    );
  }
  return <Uploader settings={settings.data} />;
}

function Uploader({ settings }: { settings: UploadSettings }) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const inputId = useId();
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>({ phase: "idle" });
  const [dragging, setDragging] = useState(false);

  // Leaving the page cancels an upload in progress.
  useEffect(() => () => controller.current?.abort(), []);

  const uploading = state.phase === "uploading";
  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  function choose(file: File | undefined) {
    if (!file || uploading) return;
    const problem = checkFile(file, settings);
    setState(
      problem
        ? {
            phase: "idle",
            notice: { tone: "error", title: "This file cannot be uploaded", text: problem },
          }
        : { phase: "ready", file },
    );
    // Picking the same file again must fire `change` again.
    if (inputRef.current) inputRef.current.value = "";
  }

  async function start(file: File) {
    const abort = new AbortController();
    controller.current = abort;
    setState({
      phase: "uploading",
      file,
      progress: { loaded: 0, total: file.size },
      cancelling: false,
    });
    try {
      const { upload, job } = await uploadFile(file, {
        signal: abort.signal,
        onProgress: (progress) =>
          setState((current) =>
            current.phase === "uploading" && current.file === file
              ? { ...current, progress }
              : current,
          ),
      });
      controller.current = null;
      await Promise.all([
        mutate(`/api/jobs/${job.id}`, { job }, { revalidate: false }),
        mutate("/api/jobs"),
        mutate("/api/uploads"),
        mutate(`/api/uploads/${upload.id}`),
      ]);
      navigate(`/activity/jobs/${job.id}`);
    } catch (error) {
      controller.current = null;
      if (abort.signal.aborted && isAbortError(error)) {
        setState({
          phase: "idle",
          notice: { tone: "info", text: `The upload of “${file.name}” was cancelled.` },
        });
        return;
      }
      const text =
        error instanceof ApiError || error instanceof StorageError
          ? error.message
          : "Something went wrong. Try again.";
      setState({
        phase: "idle",
        notice: { tone: "error", title: `“${file.name}” could not be uploaded`, text },
      });
    }
  }

  function cancel() {
    if (state.phase !== "uploading") return;
    setState({ ...state, cancelling: true });
    controller.current?.abort();
  }

  function onDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    if (uploading) return;
    const files = event.dataTransfer.files;
    if (files.length > 1) {
      setState({ phase: "idle", notice: { tone: "error", text: "Drop one file at a time." } });
      return;
    }
    choose(files[0]);
  }

  const formats = settings.extensions.join(", ");

  return (
    <Card
      title="Upload a file"
      description="kartaCMS loads each layer in the file into its own table and adds it as a layer. Your file stays in storage."
    >
      {state.phase === "uploading" ? (
        <div className="space-y-3">
          <p role="status" className="text-sm text-gray-800">
            {state.cancelling ? "Cancelling" : "Uploading"}{" "}
            <span className="font-medium">{state.file.name}</span>
            {state.cancelling ? "…" : ` (${formatBytes(state.file.size)})`}
          </p>
          <ProgressBar
            value={state.progress.total > 0 ? state.progress.loaded / state.progress.total : null}
            label="Upload progress"
            valueText={`${formatBytes(state.progress.loaded)} of ${formatBytes(state.progress.total)}`}
          />
          <div className="flex justify-end">
            <Button onClick={cancel} busy={state.cancelling}>
              Cancel upload
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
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
              "flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed p-8 text-center",
              "focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-blue-600",
              dragging ? "border-blue-600 bg-blue-50" : "border-gray-300 hover:border-gray-400",
            )}
          >
            <LuFileUp className="size-8 text-gray-400" aria-hidden />
            <span className="text-sm font-medium text-gray-900">
              Drop a file here, or <span className="text-blue-600 underline">choose a file</span>
            </span>
            <span id={helpId} className="text-xs text-gray-500">
              {formats}, up to {formatBytes(settings.maxBytes)}. A Shapefile goes in a .zip with its
              .shp, .dbf, .shx and .prj files.
            </span>
            <input
              ref={inputRef}
              id={inputId}
              type="file"
              accept={settings.extensions.join(",")}
              aria-label="Choose a file to upload"
              aria-describedby={helpId}
              className="sr-only"
              onChange={(event) => choose(event.target.files?.[0])}
            />
          </label>
          {state.phase === "idle" && state.notice && (
            <Alert
              tone={state.notice.tone}
              {...(state.notice.title ? { title: state.notice.title } : {})}
            >
              {state.notice.text}
            </Alert>
          )}
          {state.phase === "ready" && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-gray-200 p-3">
              <p className="min-w-0 text-sm">
                <span className="font-medium break-all text-gray-900">{state.file.name}</span>{" "}
                <span className="text-gray-500">{formatBytes(state.file.size)}</span>
              </p>
              <div className="flex gap-2">
                <Button onClick={() => setState({ phase: "idle" })}>Remove</Button>
                <Button variant="primary" onClick={() => start(state.file)}>
                  Upload
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
