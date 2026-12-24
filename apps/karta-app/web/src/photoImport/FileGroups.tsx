/** The files of an import by what becomes of them, each group a list to open and page through (D-190). */
import { useState } from "react";
import { LuDownload } from "react-icons/lu";
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import { formatBytes } from "../fields/bytes.ts";
import { Alert, Button, Collapsible, Spinner } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { type Choice, filesKey } from "./api.ts";
import { filesCsv, loadGroups, saveCsv } from "./csv.ts";
import { importMessage } from "./messages.ts";
import type { Group } from "./texts.ts";
import type { ImportFile } from "./types.ts";

const PAGE = 50;

interface Props {
  layerId: string;
  importId: string;
  /** What the groups were made with; empty once the import has begun. */
  choice: Choice;
}

export function FileGroups({
  groups,
  label,
  ...props
}: Props & { groups: Group[]; label: string }) {
  return (
    <ul
      aria-label={label}
      className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
    >
      {groups.map((group) => (
        <li key={group.outcome} className="px-3 py-2 text-sm">
          <Collapsible
            summary={
              <span>
                {group.label}{" "}
                <span className="font-normal text-neutral-600 tabular-nums">
                  ({group.count.toLocaleString()})
                </span>
              </span>
            }
          >
            {group.help && <p className="mb-2 text-neutral-600">{group.help}</p>}
            <FileList {...props} group={group} />
          </Collapsible>
        </li>
      ))}
    </ul>
  );
}

function FileList({ layerId, importId, choice, group }: Props & { group: Group }) {
  const [wanted, setOffset] = useState(0);
  // The group may have become shorter since.
  const offset = wanted < group.count ? wanted : 0;
  const { data, error, isValidating, mutate } = useSWR<
    { files: ImportFile[]; total: number },
    ApiError
  >(filesKey(layerId, importId, choice, group.outcome, offset, PAGE), {
    keepPreviousData: true,
    // In a preview it is as slow as that.
    shouldRetryOnError: false,
  });

  if (error) {
    return (
      <Alert title="The files could not be loaded">
        <p>{error.message}</p>
        <Button className="mt-2" onClick={() => void mutate()}>
          Try again
        </Button>
      </Alert>
    );
  }
  if (!data) return <Spinner label="Loading files" />;
  const last = Math.min(offset + PAGE, data.total);
  return (
    <div aria-busy={isValidating}>
      <ul aria-label={group.label} className="divide-y divide-neutral-100">
        {data.files.map((file, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a zip may hold a path twice, and rows have no state.
          <li key={index} className="py-1.5">
            <span className="break-all text-neutral-900">{file.path}</span>{" "}
            <span className="text-xs whitespace-nowrap text-neutral-500">
              {formatBytes(file.size)}
            </span>
            {file.featureId !== null && (
              <span className="block break-words text-neutral-600">
                <span aria-hidden>→ </span>
                <span className="sr-only">for </span>
                {file.value ?? `Feature ${file.featureId}`}
              </span>
            )}
            {group.problems && file.problem && (
              <span className="block break-words text-neutral-600">{file.problem}</span>
            )}
          </li>
        ))}
      </ul>
      {data.total > PAGE && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {/* Not `disabled` at the ends: that would drop the focus of who pages by keyboard. */}
          <Button
            aria-label={`Previous files: ${group.label}`}
            disabled={offset === 0}
            focusableWhenDisabled
            onClick={() => setOffset(offset - PAGE)}
          >
            Previous
          </Button>
          <Button
            aria-label={`Next files: ${group.label}`}
            disabled={last >= data.total}
            focusableWhenDisabled
            onClick={() => setOffset(offset + PAGE)}
          >
            Next
          </Button>
          <span role="status" className="text-neutral-600 tabular-nums">
            {(offset + 1).toLocaleString()}–{last.toLocaleString()} of {data.total.toLocaleString()}
          </span>
        </div>
      )}
    </div>
  );
}

/** Every file of the groups with its reason, as one CSV made here. */
export function DownloadList({
  layerId,
  importId,
  choice,
  groups,
  filename,
}: Props & { groups: Group[] /** The zip's. */; filename: string }) {
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    try {
      const loaded = await loadGroups(layerId, importId, choice, groups);
      saveCsv(filesCsv(loaded), `${filename.replace(/\.zip$/i, "")} - left out.csv`);
    } catch (caught) {
      toast.error(importMessage(caught), "The list could not be downloaded");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button busy={busy} onClick={() => void download()}>
      {!busy && <LuDownload className="size-4" aria-hidden />}
      Download the list
    </Button>
  );
}
