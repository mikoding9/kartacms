/**
 * The second step (D-190): which field the files match, what will happen in one
 * sentence, examples to judge it by, and the files left out with their reasons.
 * Nothing is added before the button says so, and only what was seen here.
 */
import { isWholeNumber } from "@karta/job-types/field-display";
import { attributeKind } from "@karta/job-types/row-rule";
import { type RefObject, useEffect, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { type AttachmentSettings, filesText, SETTINGS_KEY } from "../attachments/files.ts";
import { APP_NAME } from "../brand/name.ts";
import { fieldLabel } from "../fields/layerFields.ts";
import { Alert, Button, Fieldset, Radio, RadioGroup, SelectField, Spinner } from "../ui/index.tsx";
import { type Choice, importKey, previewKey } from "./api.ts";
import { DownloadList, FileGroups } from "./FileGroups.tsx";
import { importMessage } from "./messages.ts";
import { Step } from "./parts.tsx";
import {
  leftOutGroups,
  matchedPart,
  nothingToAdd,
  numberedText,
  previewSentence,
} from "./texts.ts";
import {
  type ImportPreview,
  type ImportWay,
  type PhotoImport,
  type PreviewExample,
  WAYS,
} from "./types.ts";

const WAY_LABEL: Record<ImportWay, string> = {
  name_has_value: "The file's name holds the value",
  folder_has_value: "The folder's name holds the value",
  field_has_name: "The field holds the file's name",
};

const storageKey = (id: string) => `karta.photoImport.${id}`;

/** What was chosen, kept in this tab: someone who comes back finds it as they left it. */
function useChoice(id: string) {
  const [choice, setChoice] = useState<Choice>(() => {
    try {
      const { field, way } = JSON.parse(sessionStorage.getItem(storageKey(id)) ?? "{}");
      return {
        ...(typeof field === "string" && { field }),
        ...(WAYS.includes(way) && { way }),
      };
    } catch {
      return {};
    }
  });
  const choose = (next: Choice) => {
    setChoice(next);
    try {
      sessionStorage.setItem(storageKey(id), JSON.stringify(next));
    } catch {
      // Without storage it lasts as long as the page.
    }
  };
  return [choice, choose] as const;
}

/** The fields a file can be matched with, by the name people know. */
function fieldOptions(layer: Layer, chosen: string | undefined) {
  const names = layer.attributes
    .filter(
      ({ name, type }) =>
        name !== layer.geometryColumn && (attributeKind(type) === "text" || isWholeNumber(type)),
    )
    .map(({ name }) => name);
  if (chosen !== undefined && !names.includes(chosen)) names.push(chosen);
  return names.map((name) => {
    const label = fieldLabel(layer, name);
    return { value: name, label: label === name ? name : `${label} (${name})` };
  });
}

export function PreviewStep({
  layer,
  item,
  headingRef,
  onCancel,
  onChanged,
}: {
  layer: Layer;
  item: PhotoImport;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** Asks, then ends the import. */
  onCancel: () => void;
  /** The import may be further than this: ask for it again. */
  onChanged: () => Promise<unknown>;
}) {
  const { mutate } = useSWRConfig();
  const [choice, choose] = useChoice(item.id);
  const { data: limits } = useSWR<AttachmentSettings, ApiError>(SETTINGS_KEY);
  const {
    data,
    error,
    isValidating,
    mutate: reload,
  } = useSWR<{ preview: ImportPreview }, ApiError>(previewKey(layer.id, item.id, choice), {
    keepPreviousData: true,
    // It costs a pass over the layer, and the start checks it again.
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });
  const [starting, setStarting] = useState(false);
  const [changed, setChanged] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  // While another choice loads, the last answer stays in sight but can't be started.
  const preview = error ? undefined : data?.preview;
  const waiting = isValidating || starting;
  // A chosen field that went, or changed its type, isn't offered again.
  const fieldGone = error?.code === "field_not_found" || error?.code === "invalid_field";
  const field = fieldGone ? undefined : (choice.field ?? preview?.field ?? undefined);

  const code = error?.code;
  const latest = useRef({ onChanged, mutate });
  latest.current = { onChanged, mutate };
  useEffect(() => {
    // Begun, stopped or ended elsewhere: the page shows what it is now.
    if (code === "import_not_found" || code === "import_not_ready" || code === "data_replaced") {
      latest.current.onChanged().catch(() => undefined);
    }
    if (code === "field_not_found" || code === "invalid_field") {
      void latest.current.mutate(`/api/layers/${layer.id}`);
    }
  }, [code, layer.id]);
  const options = fieldOptions(layer, field);

  function change(next: Choice) {
    setChanged(false);
    setRefusal(null);
    choose(next);
  }

  /** The lists of files too: they are of the same moment. */
  const loadAgain = () => {
    const files = `${importKey(layer.id, item.id)}/files`;
    void mutate((key) => typeof key === "string" && key.startsWith(files));
    return reload();
  };

  async function start(seen: ImportPreview) {
    setStarting(true);
    setChanged(false);
    setRefusal(null);
    try {
      await api(`${importKey(layer.id, item.id)}/start`, {
        method: "POST",
        body: { field: seen.field, way: seen.way, fingerprint: seen.fingerprint },
      });
    } catch (caught) {
      const code = caught instanceof ApiError ? caught.code : "";
      if (code === "preview_changed" || code === "nothing_matched") {
        await loadAgain().catch(() => undefined);
        setChanged(true);
      } else setRefusal(importMessage(caught));
    }
    // After a refusal too: the answer may have been lost, with the import begun.
    await onChanged().catch(() => undefined);
    setStarting(false);
  }

  return (
    <Step step={1} title="Check what goes where" headingRef={headingRef}>
      <div className="space-y-5">
        <p className="text-sm text-neutral-700">
          <span className="font-medium break-all text-neutral-900">{item.filename}</span> is here.
          Nothing has been added yet. You can leave this page and come back within a day.
        </p>

        {options.length === 0 ? (
          <Alert tone="warning" title="This layer has no field to match with">
            Files are matched with a text or whole-number field. Add one to the layer, such as a
            code, and fill it in.
          </Alert>
        ) : (
          <SelectField
            className="max-w-md"
            label="Which field matches the file names?"
            value={field ?? ""}
            placeholder={isValidating ? "Trying the fields…" : "Choose a field"}
            options={options}
            disabled={starting}
            description={
              preview?.suggested && choice.field === undefined && preview.counts.matched > 0
                ? `${APP_NAME} tried the fields, and this one fits best.`
                : undefined
            }
            onValueChange={(next) => change({ field: next })}
          />
        )}

        {changed && (
          <Alert tone="warning" title="Something changed in the meantime">
            The layer or its photos changed after you opened this, so nothing was added. This is the
            new result. Look at it again.
          </Alert>
        )}
        {options.length === 0 ? null : error ? (
          <Alert title="The files could not be matched">
            <p>{importMessage(error)}</p>
            <Button className="mt-2" onClick={() => void reload()}>
              Try again
            </Button>
          </Alert>
        ) : !preview ? (
          <div className="flex items-center gap-2 text-sm text-neutral-700" role="status">
            <Spinner className="size-4" />
            Comparing the file names with the layer…
          </div>
        ) : (
          <Result
            layer={layer}
            item={item}
            preview={preview}
            waiting={waiting}
            perFeature={limits?.perFeature}
            onWay={(way) => preview.field !== null && change({ field: preview.field, way })}
          />
        )}

        {refusal && <Alert title="The import could not be started">{refusal}</Alert>}
        <Actions
          preview={preview}
          waiting={waiting}
          starting={starting}
          onCancel={onCancel}
          onStart={start}
        />
      </div>
    </Step>
  );
}

function Result({
  layer,
  item,
  preview,
  waiting,
  perFeature,
  onWay,
}: {
  layer: Layer;
  item: PhotoImport;
  preview: ImportPreview;
  waiting: boolean;
  perFeature: number | undefined;
  onWay: (way: ImportWay) => void;
}) {
  const { counts, way, others, numbered } = preview;
  const choice: Choice = { field: preview.field ?? undefined, way };
  const groups = leftOutGroups(counts, way, perFeature);
  const left = groups.reduce((sum, group) => sum + group.count, 0);
  return (
    <div aria-busy={waiting} className="space-y-5">
      <div role="status" className="space-y-3">
        <p className="text-lg font-semibold text-neutral-900">
          {waiting ? "Checking…" : previewSentence(counts)}
        </p>
        {numbered && !waiting && (
          <Alert tone="warning" title="Look closely" live={false}>
            <p className="wrap-anywhere">{numberedText(numbered, APP_NAME)}</p>
          </Alert>
        )}
      </div>

      {preview.examples.length > 0 && preview.field !== null && (
        <Examples
          examples={preview.examples}
          way={way}
          fieldName={fieldLabel(layer, preview.field)}
        />
      )}

      {others.length > 0 && preview.field !== null && (
        <Fieldset legend="How do they match?" className="space-y-1">
          <RadioGroup value={way} disabled={waiting} onValueChange={onWay} className="space-y-1">
            {WAYS.map((value) => {
              const other = others.find((one) => one.way === value);
              if (!other && value !== way) return null;
              return (
                <Radio
                  key={value}
                  value={value}
                  label={WAY_LABEL[value]}
                  description={
                    other &&
                    `This way ${other.matched === 1 ? "1 file matches" : `${other.matched.toLocaleString()} files match`}.`
                  }
                />
              );
            })}
          </RadioGroup>
        </Fieldset>
      )}

      {counts.matched > 0 && (
        <FileGroups
          key={`matched-${preview.field}-${way}`}
          label="Files that will be added"
          layerId={layer.id}
          importId={item.id}
          choice={choice}
          groups={[{ outcome: "matched", count: counts.matched, label: "See all that match" }]}
        />
      )}

      {left > 0 && (
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-neutral-900">
              {left === 1
                ? "1 file won't be added"
                : `${left.toLocaleString()} files won't be added`}
            </h3>
            <DownloadList
              layerId={layer.id}
              importId={item.id}
              choice={choice}
              groups={groups}
              filename={item.filename}
            />
          </div>
          <FileGroups
            key={`left-${preview.field}-${way}`}
            label="Files that won't be added, by reason"
            layerId={layer.id}
            importId={item.id}
            choice={choice}
            groups={groups}
          />
        </div>
      )}
    </div>
  );
}

function Actions({
  preview,
  waiting,
  starting,
  onCancel,
  onStart,
}: {
  preview: ImportPreview | undefined;
  waiting: boolean;
  starting: boolean;
  onCancel: () => void;
  onStart: (seen: ImportPreview) => void;
}) {
  const reason = preview && !waiting ? nothingToAdd(preview.counts) : null;
  const matched = preview?.counts.matched ?? 0;
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 border-t border-neutral-200 pt-4">
      {reason && (
        <p id="nothing-to-add" className="min-w-0 flex-1 basis-48 text-sm text-neutral-700">
          {reason}
        </p>
      )}
      <Button disabled={starting} onClick={onCancel}>
        Cancel the import
      </Button>
      <Button
        variant="primary"
        busy={starting}
        disabled={!preview || waiting || matched === 0}
        focusableWhenDisabled
        aria-describedby={reason ? "nothing-to-add" : undefined}
        onClick={() => preview && onStart(preview)}
      >
        {matched > 0 ? `Add ${filesText(matched)}` : "Add"}
      </Button>
    </div>
  );
}

const CELL = "px-3 py-2 text-left align-top break-words";

/** A few files with the feature each one goes to; what matched stands out. */
function Examples({
  examples,
  way,
  fieldName,
}: {
  examples: PreviewExample[];
  way: ImportWay;
  fieldName: string;
}) {
  return (
    <div className="rounded-md border border-neutral-200">
      <table className="w-full table-fixed text-sm">
        <caption className="px-3 pt-2 text-left font-medium text-neutral-900">
          For example. Is this right?
        </caption>
        <thead className="text-xs text-neutral-600">
          <tr>
            <th scope="col" className={`${CELL} font-medium`}>
              File
            </th>
            <th scope="col" className={`${CELL} font-medium`}>
              {fieldName}
            </th>
            <th scope="col" className={`${CELL} font-medium`}>
              Goes to
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100 text-neutral-800">
          {examples.map(({ path, value, featureId, title }) => {
            const part = matchedPart(path, value, way);
            return (
              <tr key={`${featureId}:${path}`}>
                <td className={CELL}>
                  <Marked text={path} part={part?.in === "path" ? part : null} />
                </td>
                <td className={CELL}>
                  <Marked text={value} part={part?.in === "value" ? part : null} />
                </td>
                <td className={CELL}>{title || `Feature ${featureId}`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Marked({ text, part }: { text: string; part: { start: number; end: number } | null }) {
  if (!part) return text;
  return (
    <>
      {text.slice(0, part.start)}
      <mark className="rounded-sm bg-primary-50 font-semibold text-link-strong">
        {text.slice(part.start, part.end)}
      </mark>
      {text.slice(part.end)}
    </>
  );
}
