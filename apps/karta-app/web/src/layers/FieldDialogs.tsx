/**
 * The dialogs of Layer detail › Fields that change the table of an uploaded layer
 * (D-178): add, rename and remove a field; and the strip that shows the change
 * being made and how it ended. The work is a job (fieldChanges.ts), so a dialog
 * closes as soon as the job is taken on.
 */
import { Fragment, useState } from "react";
import useSWR from "swr";
import { Link } from "wouter";
import { isJobActive, JobProgress, JobStatusBadge } from "../activity/shared.tsx";
import { ApiError } from "../api/client.ts";
import type { FieldType, FieldUsage, Job, Layer, StyleUse } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { fieldLabel } from "../fields/layerFields.ts";
import {
  Alert,
  Button,
  ConfirmDialog,
  FormDialog,
  SelectField,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import {
  clearFieldOutcome,
  type FieldChange,
  fieldUsageKey,
  useFieldChanges,
  useStartFieldChange,
} from "./fieldChanges.ts";
import { FIELD_TYPE_OPTIONS, fieldNameProblem, takenNames } from "./fieldTypes.ts";
import { layerMessage } from "./messages.ts";

/** The refusals about the name, said beside it. */
const NAME_REFUSALS = new Set(["field_name_taken", "invalid_field_name"]);

/** Starts a change; keeps what the server refuses for the dialog. */
function useChange(layer: Layer, onStarted: () => void) {
  const start = useStartFieldChange(layer.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | undefined>();
  const run = async (change: FieldChange) => {
    setBusy(true);
    setError(null);
    try {
      await start(change);
      onStarted();
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && NAME_REFUSALS.has(caught.code)) {
        setNameError(caught.message);
      } else setError(layerMessage(caught));
      setBusy(false);
      return false;
    }
  };
  return { run, busy, error, nameError, setNameError };
}

export function AddFieldDialog({ layer, onClose }: { layer: Layer; onClose: () => void }) {
  const { run, busy, error, nameError, setNameError } = useChange(layer, onClose);
  const [name, setName] = useState("");
  const [type, setType] = useState<FieldType>("text");
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title="Add a field"
      description="Features that are already there get an empty value."
      submitLabel="Add field"
      busy={busy}
      onSubmit={() => {
        const problem = fieldNameProblem(name, takenNames(layer));
        setNameError(problem);
        if (!problem) void run({ action: "add", name: name.trim(), type });
      }}
    >
      <TextField
        label="Name"
        description="The column's name in the table, the API and exports. You can give it a label afterwards."
        value={name}
        error={nameError}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        onChange={(event) => {
          setName(event.target.value);
          setNameError(undefined);
        }}
      />
      <SelectField
        label="Type"
        description="The type can't be changed later."
        options={FIELD_TYPE_OPTIONS}
        value={type}
        onValueChange={setType}
      />
      {error && <Alert title="The field could not be added">{error}</Alert>}
    </FormDialog>
  );
}

export function RenameFieldDialog({
  layer,
  name,
  onClose,
}: {
  layer: Layer;
  name: string;
  onClose: () => void;
}) {
  const { run, busy, error, nameError, setNameError } = useChange(layer, onClose);
  const [next, setNext] = useState(name);
  const unchanged = next.trim() === name;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Rename the field “${name}”`}
      description="To change only the wording people see, give the field a label in its row instead. A label is enough for popups, tables and legends, and nothing else changes."
      submitLabel="Rename field"
      busy={busy}
      submitDisabled={unchanged}
      onSubmit={() => {
        // Another case of the same name is a new name.
        const problem = fieldNameProblem(
          next,
          takenNames(layer).filter((other) => other !== name),
        );
        setNameError(problem);
        if (!problem) void run({ action: "rename", name, newName: next.trim() });
      }}
    >
      <TextField
        label="New name"
        description="The column's name in the table, the tiles, the API and exports. This layer's styles, settings, charts, map filters and row rules follow; anything outside that uses the old name, such as a script, has to be changed by hand."
        value={next}
        error={nameError}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        onChange={(event) => {
          setNext(event.target.value);
          setNameError(undefined);
        }}
      />
      {error && <Alert title="The field could not be renamed">{error}</Alert>}
    </FormDialog>
  );
}

const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

const SETTING_TEXT: Record<FieldUsage["settings"][number], string> = {
  fields: "its label and how it is shown",
  search: "the map viewer's search",
  time: "the time attribute",
  featureId: "the feature id",
};

/** Whether something keeps the field: a row rule, a map's filter, or being the feature id. */
const isBlocked = (usage: FieldUsage) =>
  usage.rowRules > 0 ||
  usage.maps.length + usage.otherMaps > 0 ||
  usage.settings.includes("featureId");

export function RemoveFieldDialog({
  layer,
  name,
  onClose,
}: {
  layer: Layer;
  name: string;
  onClose: () => void;
}) {
  const { run, busy, error } = useChange(layer, onClose);
  const usage = useSWR<FieldUsage, ApiError>(fieldUsageKey(layer.id, name));
  const blocked = usage.data ? isBlocked(usage.data) : false;
  const label = fieldLabel(layer, name);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Remove the field “${name}”?`}
      confirmLabel="Remove field"
      tone="danger"
      busy={busy}
      // What is on screen must be what is true now, not what was cached.
      confirmDisabled={blocked || usage.isValidating || (!usage.data && !usage.error)}
      onConfirm={() => {
        // Refused: something may use it by now.
        void run({ action: "remove", name }).then((started) => {
          if (!started) void usage.mutate();
        });
      }}
    >
      <p>
        The field{label !== name && ` (“${label}”)`} and its values are deleted from every feature.
        This cannot be undone.
      </p>
      {usage.data ? (
        <UsageNotice layer={layer} usage={usage.data} />
      ) : usage.error ? (
        <p className="mt-3">
          What uses the field could not be looked up: {usage.error.message} It is not removed while
          a map's filter or a row rule uses it.
        </p>
      ) : (
        <p className="mt-3 flex items-center gap-2">
          <Spinner className="size-4 text-neutral-400" /> Looking for what uses it…
        </p>
      )}
      {layer.mode === "published" && !blocked && (
        <p className="mt-3">
          The layer is rebuilt afterwards; the current build serves until then.
        </p>
      )}
      {error && (
        <div className="mt-3">
          <Alert title="The field could not be removed">{error}</Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}

const USE_TEXT: Record<StyleUse, string> = {
  look: "its colours or sizes no longer follow the field",
  height: "its raised shapes lie flat on the ground",
  base: "its raised shapes start on the ground",
  weight: "its heat map is empty",
  order: "its draw order no longer follows the field",
  label: "its labels no longer show or follow it",
  filter: "what is filtered by it is no longer drawn",
};

/** What happens to a style, or to several, without the field, by what it was used for, as one clause. */
export function withoutField(uses: readonly StyleUse[], several = false): string {
  const texts = uses.map((use) =>
    several ? USE_TEXT[use].replace(/^its /, "their ") : USE_TEXT[use],
  );
  const last = texts.pop() ?? "";
  return texts.length > 0 ? `${texts.join(", ")}${texts.length > 1 ? "," : ""} and ${last}` : last;
}

/** The styles that use the field for the same things, together: the sentence is said once for them. */
function alike(styles: FieldUsage["styles"]): FieldUsage["styles"][] {
  const groups = new Map<string, FieldUsage["styles"]>();
  for (const style of styles) {
    const key = style.uses.join();
    groups.set(key, [...(groups.get(key) ?? []), style]);
  }
  return [...groups.values()];
}

function UsageNotice({ layer, usage }: { layer: Layer; usage: FieldUsage }) {
  const canAdminister = can(useCurrentUser(), "administer");
  const { styles, maps, otherMaps, mapStyles, mapStyleUses, mapBlocks, rowRules } = usage;
  const settings = usage.settings.filter((setting) => setting !== "featureId");
  const mapCount = maps.length + otherMaps;
  return (
    <>
      {isBlocked(usage) && (
        <div className="mt-3">
          <Alert tone="warning" title="It can't be removed yet">
            <ul className="list-disc space-y-1 pl-5">
              {usage.settings.includes("featureId") && (
                <li>It is the layer's feature id. Choose another one under Features first.</li>
              )}
              {rowRules > 0 && (
                <li>
                  {count(rowRules, "row rule uses it.", "row rules use it.")}{" "}
                  {canAdminister ? (
                    <Link href={`/layers/${layer.id}/permissions`} className="underline">
                      Open Permissions
                    </Link>
                  ) : (
                    "Only an admin can change a row rule."
                  )}
                </li>
              )}
              {mapCount > 0 && (
                <li>
                  {count(mapCount, "map filters the layer by it", "maps filter the layer by it")}
                  {maps.length > 0 ? ":" : "."}
                  {maps.length > 0 && (
                    <ul aria-label="Maps that filter by it" className="list-disc pl-5">
                      {maps.map((map) => (
                        <li key={map.id}>
                          <Link href={`/maps/${map.id}`} className="underline">
                            {map.title}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                  {otherMaps > 0 && (
                    <p>
                      {maps.length > 0
                        ? `And ${count(otherMaps, "map", "maps")} you can't open.`
                        : `You can't open ${otherMaps === 1 ? "it" : "them"}; ask an admin.`}
                    </p>
                  )}
                </li>
              )}
            </ul>
          </Alert>
        </div>
      )}
      {mapStyles > 0 && (
        <p className="mt-3">
          {count(mapStyles, "map has a style of its own", "maps have styles of their own")} that{" "}
          {mapStyles === 1 ? "uses" : "use"} it. Without the field,{" "}
          {withoutField(mapStyleUses, mapStyles > 1)}.
        </p>
      )}
      {mapBlocks > 0 && (
        <p className="mt-3">
          {count(mapBlocks, "map shows", "maps show")} a number, a chart or a filter of it, which
          would stop working.
        </p>
      )}
      {styles.length > 0 && (
        <div className="mt-3">
          <p>
            {styles.length === 1 ? "This style uses it." : "These styles use it."} Without the
            field:
          </p>
          <ul aria-label="Styles using this field" className="mt-1 list-disc pl-5">
            {alike(styles).map((group) => (
              <li key={group[0]?.id}>
                {group.map((style, index) => (
                  <Fragment key={style.id}>
                    {index > 0 && (index === group.length - 1 ? " and " : ", ")}
                    <Link
                      href={`/layers/${layer.id}/styles/${style.id}`}
                      className="text-link hover:underline"
                    >
                      {style.name}
                    </Link>
                  </Fragment>
                ))}
                : {withoutField(group[0]?.uses ?? [], group.length > 1)}.
              </li>
            ))}
          </ul>
        </div>
      )}
      {settings.length > 0 && (
        <p className="mt-3">
          It also goes from the layer's settings:{" "}
          {settings.map((setting) => SETTING_TEXT[setting] ?? setting).join(", ")}.
        </p>
      )}
      {styles.length === 0 && settings.length === 0 && !isBlocked(usage) && (
        <p className="mt-3">Nothing else uses it.</p>
      )}
    </>
  );
}

const quoted = (name: string) => <span className="font-medium break-words">“{name}”</span>;

function ActiveText({ change }: { change: FieldChange | null }) {
  switch (change?.action) {
    case "add":
      return <>Adding {quoted(change.name)}.</>;
    case "rename":
      return (
        <>
          Renaming {quoted(change.name)} to {quoted(change.newName)}.
        </>
      );
    case "remove":
      return <>Removing {quoted(change.name)}.</>;
    default:
      return <>A field of this layer is being changed.</>;
  }
}

function DoneText({ change }: { change: FieldChange }) {
  if (change.action === "add") return <>{quoted(change.name)} was added.</>;
  if (change.action === "remove") return <>{quoted(change.name)} was removed.</>;
  return (
    <>
      {quoted(change.name)} is now {quoted(change.newName)}.
    </>
  );
}

const FAILED_TITLE: Record<FieldChange["action"], string> = {
  add: "The field could not be added",
  rename: "The field could not be renamed",
  remove: "The field could not be removed",
};

const jobLink = (jobId: string) => (
  <Link href={`/jobs/${jobId}`} className="link-inline">
    Open the job
  </Link>
);

/** The change being made, or how the last one ended; nothing otherwise. */
export function FieldChangeStatus({ layer }: { layer: Layer }) {
  const { job: tracked, outcome } = useFieldChanges(layer.id);
  // Kept up to date by useFollowFieldChanges.
  const { data } = useSWR<{ job: Job }, ApiError>(
    tracked ? `/api/jobs/${encodeURIComponent(tracked.id)}` : null,
  );
  if (tracked) {
    const job = data?.job;
    return (
      <div className="mb-4 space-y-2 rounded-md bg-neutral-50 p-3 text-sm">
        <p role="status" className="text-neutral-800">
          <ActiveText change={tracked.change} /> You can leave this page; the job goes on.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          {job && isJobActive(job) && <JobStatusBadge status={job.status} />}
          {job && <JobProgress job={job} />}
          {jobLink(tracked.id)}
        </div>
      </div>
    );
  }
  if (!outcome) return null;
  const { change, status, result } = outcome;
  const warnings = result?.style_warnings ?? [];
  return (
    <div className="mb-4">
      {status === "succeeded" ? (
        <Alert tone="success">
          <DoneText change={change} />{" "}
          {result?.build_job_id && (
            <>
              The layer is being rebuilt; the current build serves until then.{" "}
              <Link href={`/layers/${layer.id}/publishing`} className="underline">
                Open the Publishing tab
              </Link>
            </>
          )}
          {warnings.length > 0 && (
            <>
              <p className="mt-1">Styles that used it, to look over:</p>
              <ul aria-label="Styles to look over" className="list-disc pl-5">
                {warnings.map((warning) => (
                  <li key={warning.style_id}>
                    <Link
                      href={`/layers/${layer.id}/styles/${warning.style_id}`}
                      className="underline"
                    >
                      {warning.style_name}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Alert>
      ) : (
        <Alert
          tone={status === "cancelled" ? "warning" : "error"}
          title={status === "cancelled" ? "The change was cancelled" : FAILED_TITLE[change.action]}
        >
          {outcome.error && <p className="whitespace-pre-line">{outcome.error}</p>}
          <p>The layer is unchanged. {jobLink(outcome.jobId)}</p>
          <Button
            variant="ghost"
            className="mt-1 -ml-2 px-2 py-1 text-xs"
            onClick={() => clearFieldOutcome(layer.id)}
          >
            Dismiss
          </Button>
        </Alert>
      )}
    </div>
  );
}

/** A save refused because the layer's fields changed meanwhile (409 `fields_changed`). */
export function FieldsChangedNotice({ onLoad }: { onLoad: () => void }) {
  return (
    <Alert tone="warning" title="The layer's fields changed meanwhile">
      <p>
        Your changes were not saved. They are still here, except for fields that are gone. Look them
        over and save again, or load the saved settings and drop your changes.
      </p>
      <Button className="mt-2" onClick={onLoad}>
        Load the saved settings
      </Button>
    </Alert>
  );
}
