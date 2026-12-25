/**
 * Add many photos (D-190), on a page of its own: choose a zip, check what goes where,
 * add. Where an import is comes from the server, so one can leave and come back at any
 * step, but for the sending itself. `/layers/:id/photos` starts one and lists the last
 * ones; `/layers/:id/photos/:importId` shows one, and its report once it is over.
 */
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { type ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { type AttachmentSettings, SETTINGS_KEY } from "../attachments/files.ts";
import { canHaveAttachments } from "../layers/attachmentSummary.ts";
import {
  Alert,
  Button,
  ButtonLink,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  ProgressBar,
  Spinner,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import {
  fetchLeftOut,
  importKey,
  importPage,
  isActive,
  reloadAttachments,
  useImport,
  useImports,
} from "./api.ts";
import { ChooseZip } from "./ChooseZip.tsx";
import { DownloadList, FileGroups } from "./FileGroups.tsx";
import { ImportList } from "./ImportList.tsx";
import { importMessage } from "./messages.ts";
import { PreviewStep } from "./PreviewStep.tsx";
import { FocusNext, Step, UndoButton, useFocusOnChange } from "./parts.tsx";
import { addedText, importedSoFar, reportGroups, SEND_AGAIN } from "./texts.ts";
import type { LeftOutCounts, PhotoImport } from "./types.ts";

export function PhotoImportPage({
  layerId,
  importId,
}: {
  layerId: string;
  importId?: string | undefined;
}) {
  const { data, error } = useSWR<{ layer: Layer }, ApiError>(
    `/api/layers/${encodeURIComponent(layerId)}`,
  );
  if (!data) {
    if (error?.status === 404) {
      return (
        <EmptyState
          title="Layer not found"
          action={
            <Link href="/layers" className="text-sm text-link hover:underline">
              Back to layers
            </Link>
          }
        >
          It may have been deleted, or the link is wrong.
        </EmptyState>
      );
    }
    return error ? (
      <Alert title="The layer could not be loaded">{error.message}</Alert>
    ) : (
      <div className="flex justify-center py-12">
        <Spinner label="Loading layer" />
      </div>
    );
  }
  const { layer } = data;
  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Add many photos"
        description={
          <>
            From a zip, to the features of <span className="break-words">{layer.title}</span>
          </>
        }
        breadcrumbs={[
          { label: "Layers", href: "/layers" },
          { label: layer.title, href: `/layers/${layer.id}` },
          { label: "Add many photos" },
        ]}
      />
      {!layer.canManage || !canHaveAttachments(layer) ? (
        <Alert tone="info">
          {layer.canManage
            ? "The features of this layer can't have photos and files."
            : "Only whoever manages this layer can add many photos at once."}
        </Alert>
      ) : (
        <Import layer={layer} importId={importId} />
      )}
    </div>
  );
}

function Import({ layer, importId }: { layer: Layer; importId: string | undefined }) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusNext = useRef(false);
  const goTo = (id?: string) => {
    focusNext.current = true;
    navigate(importPage(layer.id, id), { replace: true });
  };
  return (
    <FocusNext value={focusNext}>
      {importId !== undefined ? (
        <OneImport
          key={importId}
          layer={layer}
          id={importId}
          headingRef={headingRef}
          onGone={() => goTo()}
        />
      ) : (
        <NewImport
          layer={layer}
          headingRef={headingRef}
          onSent={(sent) => {
            void mutate(importKey(layer.id, sent.id), { import: sent }, { revalidate: false });
            goTo(sent.id);
          }}
        />
      )}
    </FocusNext>
  );
}

function NewImport({
  layer,
  headingRef,
  onSent,
}: {
  layer: Layer;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSent: (sent: PhotoImport) => void;
}) {
  const { data, error } = useImports(layer.id);
  const imports = data?.imports ?? [];
  return (
    <div className="space-y-6">
      {!layer.attachments?.enabled ? (
        <Alert tone="info" title="Photos and files are off for this layer">
          <Link href={`/layers/${layer.id}/data`} className="underline">
            Turn them on under Photos and files
          </Link>
        </Alert>
      ) : !data && !error ? (
        <Spinner label="Loading imports" />
      ) : (
        <ChooseZip
          layer={layer}
          active={imports.find(isActive)}
          headingRef={headingRef}
          onSent={onSent}
        />
      )}
      <ImportList layerId={layer.id} imports={imports} />
    </div>
  );
}

function OneImport({
  layer,
  id,
  headingRef,
  onGone,
}: {
  layer: Layer;
  id: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** It was ended from here, and there is no report. */
  onGone: () => void;
}) {
  const { mutate } = useSWRConfig();
  const { data, error, mutate: reload } = useImport(layer.id, id);
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const item = data?.import;
  const status = item?.status;

  /** What opened the question, to go back to if it is still there. */
  const opener = useRef<Element | null>(null);
  const ask = () => {
    opener.current = document.activeElement;
    setAsking(true);
  };

  useFocusOnChange(status, headingRef);
  // The step changed: what depends on it is loaded again.
  const seen = useRef(status);
  useEffect(() => {
    const before = seen.current;
    seen.current = status;
    if (before === undefined || status === undefined || before === status) return;
    void reloadAttachments(mutate, layer.id);
    // Another question now, with another answer: it is asked anew.
    if (status === "importing") setAsking(false);
  }, [status, mutate, layer.id]);

  /**
   * Before anything is added the import goes with its zip; later it stops, and what was
   * added stays. This page may be behind: one that has gone further than what was agreed
   * to end is shown instead.
   */
  async function stop(shown: PhotoImport) {
    setStopping(true);
    try {
      if (shown.status !== "importing") {
        const latest = await api<{ import: PhotoImport }>(importKey(layer.id, id));
        const { status: now } = latest.import;
        const same =
          shown.status === "uploading"
            ? now === "uploading"
            : now === "reading" || now === "preview";
        if (!same) {
          toast.info("This import has gone on in the meantime. Nothing was stopped.");
          await reload(latest, { revalidate: false });
          return;
        }
      }
      const { import: now } = await api<{ import: PhotoImport | null }>(
        `${importKey(layer.id, id)}/stop`,
        { method: "POST" },
      );
      // It may have begun in another tab: then there is a report to see.
      if (now) await reload({ import: now }, { revalidate: false });
      else {
        toast.success("The import was cancelled. Nothing was added.");
        onGone();
      }
    } catch (caught) {
      toast.error(importMessage(caught), "The import could not be stopped");
      void reload();
    } finally {
      setStopping(false);
      setAsking(false);
      void reloadAttachments(mutate, layer.id);
    }
  }

  if (error?.status === 404) {
    return (
      <EmptyState
        title="This import is gone"
        action={<ButtonLink href={importPage(layer.id)}>Add many photos</ButtonLink>}
      >
        Most likely it waited a day without anyone adding the photos, and was ended: then nothing
        was added. It may also have been cancelled, or be over for more than 30 days.
      </EmptyState>
    );
  }
  if (!item) {
    return error ? (
      <Alert title="The import could not be loaded">
        <p>{error.message}</p>
        <Button className="mt-2" onClick={() => void reload()}>
          Try again
        </Button>
      </Alert>
    ) : (
      <Spinner label="Loading the import" />
    );
  }

  const importing = item.status === "importing";
  return (
    <>
      {item.status === "uploading" ? (
        <Step step={0} title="The zip isn't all here" headingRef={headingRef}>
          <p className="text-sm text-neutral-700">
            <span className="font-medium break-all">{item.filename}</span> was not sent to the end.
            If it is still being sent in another tab or by someone else, wait for that. Otherwise
            start again. Nothing has been added.
          </p>
          <Buttons>
            <Button onClick={() => void reload()}>Look again</Button>
            <Button variant="primary" busy={stopping} onClick={() => void stop(item)}>
              Start again
            </Button>
          </Buttons>
        </Step>
      ) : item.status === "reading" ? (
        <Step step={1} title="Looking into the zip" headingRef={headingRef}>
          <Working item={item} label="Looking into the zip">
            <span className="font-medium break-all">{item.filename}</span> is here. Nothing has been
            added yet. You can leave this page: the layer's Data tab brings you back.
          </Working>
          <Buttons>
            <Button onClick={ask}>Cancel the import</Button>
          </Buttons>
        </Step>
      ) : item.status === "preview" ? (
        <PreviewStep
          layer={layer}
          item={item}
          headingRef={headingRef}
          onCancel={ask}
          onChanged={() => reload()}
        />
      ) : importing ? (
        <Step step={2} title="Adding the photos" headingRef={headingRef}>
          <Working item={item} label="Adding the photos" valueText={importingText(item)}>
            {(item.progress ?? 0) === 0 && importedSoFar(item.counts).done === 0
              ? "This starts in a moment, or when another import is done. "
              : ""}
            You can leave this page: it goes on without you.
          </Working>
          <Buttons>
            <Button onClick={ask}>Stop</Button>
          </Buttons>
        </Step>
      ) : (
        <Report layer={layer} item={item} headingRef={headingRef} />
      )}
      <ConfirmDialog
        open={asking && isActive(item)}
        onOpenChange={(open) => !open && !stopping && setAsking(false)}
        title={importing ? "Stop adding photos?" : "Cancel this import?"}
        confirmLabel={importing ? "Stop" : "Cancel the import"}
        cancelLabel={importing ? "Go on" : "Keep it"}
        tone="danger"
        busy={stopping}
        // The button that opened it may be gone with its step.
        finalFocus={() =>
          opener.current instanceof HTMLElement && opener.current.isConnected
            ? opener.current
            : (headingRef.current ?? true)
        }
        onConfirm={() => void stop(item)}
      >
        {importing ? (
          <p>What was added so far stays, and can be undone. {SEND_AGAIN}</p>
        ) : (
          <p>Nothing has been added. The zip is deleted, so to go on later you send it again.</p>
        )}
      </ConfirmDialog>
    </>
  );
}

const Buttons = ({ children }: { children: ReactNode }) => (
  <div className="mt-4 flex flex-wrap justify-end gap-2">{children}</div>
);

function importingText(item: PhotoImport): string {
  const { done, total } = importedSoFar(item.counts);
  return `${done.toLocaleString()} of ${total.toLocaleString()}`;
}

function Working({
  item,
  label,
  valueText,
  children,
}: {
  item: PhotoImport;
  label: string;
  valueText?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-3">
      <ProgressBar
        value={item.progress ?? null}
        label={label}
        {...(valueText !== undefined && { valueText })}
      />
      <p className="text-sm text-neutral-700">{children}</p>
    </div>
  );
}

const REPORT_TITLE: Partial<Record<PhotoImport["status"], string>> = {
  done: "The import is done",
  stopped: "The import was stopped",
  failed: "The import failed",
  undone: "The import was undone",
};

const NONE_LEFT: LeftOutCounts = {
  unmatched: 0,
  several: 0,
  overLimit: 0,
  existing: 0,
  repeated: 0,
  unusable: 0,
};

function Report({
  layer,
  item,
  headingRef,
}: {
  layer: Layer;
  item: PhotoImport;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const { counts, status } = item;
  const undone = status === "undone";
  const leftOut = useSWR<LeftOutCounts, ApiError>(
    ["photo-import-left-out", layer.id, item.id, status],
    () => fetchLeftOut(layer.id, item),
  );
  const { data: limits } = useSWR<AttachmentSettings, ApiError>(SETTINGS_KEY);
  const groups = reportGroups(
    counts,
    leftOut.data ?? NONE_LEFT,
    item.way ?? "name_has_value",
    limits?.perFeature,
  );
  const left = groups.filter((group) => group.outcome !== "added");
  const added = groups.filter((group) => group.outcome === "added");
  const unfinished = counts.waiting > 0 && !undone;
  return (
    <Step step={null} title={REPORT_TITLE[status] ?? "The import is over"} headingRef={headingRef}>
      <div className="space-y-5">
        <div className="space-y-2">
          <p className="text-sm break-all text-neutral-600">{item.filename}</p>
          {status === "failed" && item.error && (
            <Alert>
              <p className="break-words whitespace-pre-line">{item.error}</p>
            </Alert>
          )}
          <p role="status" className="text-lg font-semibold text-neutral-900">
            {undone ? "What it had added was removed." : addedText(counts.added)}
          </p>
          {undone && (
            <p className="text-sm text-neutral-700">
              Each photo or file can be restored for 30 days: open its feature under Data.
            </p>
          )}
          {unfinished && <p className="text-sm text-neutral-700">{SEND_AGAIN}</p>}
        </div>

        {added.length > 0 && !undone && (
          <FileGroups
            label="Files that were added"
            layerId={layer.id}
            importId={item.id}
            choice={{}}
            groups={added}
          />
        )}
        {leftOut.error ? (
          <Alert title="The files that were left out could not be loaded">
            <p>{leftOut.error.message}</p>
            <Button className="mt-2" onClick={() => void leftOut.mutate()}>
              Try again
            </Button>
          </Alert>
        ) : (
          !leftOut.data && <Spinner label="Loading the files that were left out" />
        )}
        {leftOut.data && left.length > 0 && (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-neutral-900">
                {/* The groups say how many. */}
                Files this import did not add
              </h3>
              <DownloadList
                layerId={layer.id}
                importId={item.id}
                choice={{}}
                groups={left}
                filename={item.filename}
              />
            </div>
            <FileGroups
              label="Files that were not added, by reason"
              layerId={layer.id}
              importId={item.id}
              choice={{}}
              groups={left}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-neutral-200 pt-4">
          {item.canUndo && (
            <UndoButton
              layerId={layer.id}
              item={item}
              label="Undo this import"
              focusAfter={() => headingRef.current}
            />
          )}
          {layer.attachments?.enabled && (
            <ButtonLink href={importPage(layer.id)}>Add another zip</ButtonLink>
          )}
          <ButtonLink href={`/layers/${layer.id}/data`} variant="primary">
            Open the data
          </ButtonLink>
        </div>
      </div>
    </Step>
  );
}
