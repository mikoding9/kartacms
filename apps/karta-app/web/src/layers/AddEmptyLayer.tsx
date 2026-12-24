/**
 * Add layer › Start empty (D-179): a title, a team, what the features are and their
 * fields. The worker makes the table and the layer as a `layer_create` job; the form
 * follows it and then opens the layer's Data tab with a first feature to draw.
 */
import { useEffect, useRef, useState } from "react";
import { LuPlus, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import {
  isJobActive,
  JobProgress,
  JobStatusBadge,
  jobRefreshInterval,
  usePolledSWR,
} from "../activity/shared.tsx";
import { api } from "../api/client.ts";
import type { CreateEmptyLayerInput, FieldType, Job } from "../api/types.ts";
import {
  Alert,
  Button,
  Fieldset,
  IconButton,
  Input,
  Radio,
  RadioGroup,
  Select,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { TeamField, type TeamOptions, useTeamChoice, WithTeams } from "../uploads/TeamField.tsx";
import { FIELD_TYPE_OPTIONS, fieldNameProblem, MAX_FIELDS, OWN_COLUMNS } from "./fieldTypes.ts";
import { layerMessage } from "./messages.ts";
import { Card } from "./shared.tsx";

type GeometryType = CreateEmptyLayerInput["geometryType"];

const GEOMETRY: { value: GeometryType; label: string; help: string }[] = [
  { value: "point", label: "Points", help: "Places, such as sites or trees." },
  { value: "line", label: "Lines", help: "Such as roads, pipes or routes." },
  { value: "polygon", label: "Areas", help: "Such as parcels, zones or buildings." },
];

interface FieldDraft {
  id: number;
  name: string;
  type: FieldType;
}

export function AddEmptyLayer() {
  return <WithTeams>{(options) => <EmptyLayerForm options={options} />}</WithTeams>;
}

/** The layer a finished job made. */
const madeLayer = (job: Job): string | null =>
  typeof job.result?.layer_id === "string"
    ? job.result.layer_id
    : (job.result?.layer_ids?.[0] ?? job.layerId);

function EmptyLayerForm({ options }: { options: TeamOptions }) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const team = useTeamChoice(options);
  const [title, setTitle] = useState("");
  const [geometryType, setGeometryType] = useState<GeometryType>("point");
  const [fields, setFields] = useState<FieldDraft[]>([{ id: 0, name: "", type: "text" }]);
  const nextId = useRef(1);
  const addRef = useRef<HTMLButtonElement>(null);
  const [errors, setErrors] = useState<{ title?: string; fields?: Record<number, string> }>({});
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);

  const { data, error: jobError } = usePolledSWR<{ job: Job }>(
    jobId ? `/api/jobs/${encodeURIComponent(jobId)}` : null,
    jobRefreshInterval,
    { matchEvent: (event) => event.id === jobId },
  );
  const job = jobId && data?.job.id === jobId ? data.job : null;
  const status = job?.status;
  const layerId = job && status === "succeeded" ? madeLayer(job) : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the job ends well.
  useEffect(() => {
    if (status !== "succeeded") return;
    void mutate("/api/layers");
    void mutate("/api/jobs");
    navigate(layerId ? `/layers/${layerId}/data?draw=1` : "/layers");
  }, [status, layerId]);

  const setField = (id: number, update: Partial<FieldDraft>) => {
    setFields((current) =>
      current.map((field) => (field.id === id ? { ...field, ...update } : field)),
    );
    setErrors(({ fields: { [id]: _fixed, ...rest } = {}, ...others }) => ({
      ...others,
      fields: rest,
    }));
  };

  async function submit() {
    const named = fields.filter((field) => field.name.trim() !== "");
    const fieldErrors: Record<number, string> = {};
    const taken = [...OWN_COLUMNS];
    for (const field of named) {
      const problem = fieldNameProblem(field.name, taken);
      if (problem) fieldErrors[field.id] = problem;
      taken.push(field.name.trim());
    }
    const titleError = title.trim() ? undefined : "Enter a title.";
    setErrors({ ...(titleError && { title: titleError }), fields: fieldErrors });
    setError(null);
    const teamFits = team.check();
    if (titleError || !teamFits || Object.keys(fieldErrors).length > 0) return;

    const body: CreateEmptyLayerInput = {
      title: title.trim(),
      ...(team.team && { teamId: team.team.id }),
      geometryType,
      fields: named.map((field) => ({ name: field.name.trim(), type: field.type })),
    };
    setSending(true);
    try {
      const result = await api<{ job: Job }>("/api/layers/empty", { method: "POST", body });
      await mutate(`/api/jobs/${result.job.id}`, result, { revalidate: false });
      void mutate("/api/jobs");
      setJobId(result.job.id);
    } catch (caught) {
      if (team.refuse(caught)) return;
      setError(layerMessage(caught));
    } finally {
      setSending(false);
    }
  }

  // Until the page moves on, or the job failed: then the form is back as it was.
  if (jobId && status !== "failed" && status !== "cancelled") {
    return (
      <Card title="Start empty">
        {jobError && !job ? (
          <Alert title="The job could not be loaded">{jobError.message}</Alert>
        ) : (
          <div className="space-y-2 text-sm">
            <p role="status" className="text-neutral-800">
              Making the layer <span className="font-medium break-words">“{title.trim()}”</span>. It
              opens here when it is ready. You can leave this page; the job goes on.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {job && isJobActive(job) ? (
                <>
                  <JobStatusBadge status={job.status} />
                  <JobProgress job={job} />
                </>
              ) : (
                <Spinner className="size-4 text-neutral-400" />
              )}
              <Link href={`/jobs/${jobId}`} className="link-inline">
                Open the job
              </Link>
            </div>
          </div>
        )}
      </Card>
    );
  }

  const full = fields.length >= MAX_FIELDS;
  return (
    <Card
      title="Start empty"
      description="Make a layer without a file and draw its features on the map. You can replace its data with a file later."
    >
      <form
        noValidate
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!sending) void submit();
        }}
      >
        <TextField
          label="Title"
          className="max-w-xl"
          value={title}
          maxLength={200}
          error={errors.title}
          onChange={(event) => {
            setTitle(event.target.value);
            setErrors(({ title: _fixed, ...rest }) => rest);
          }}
        />
        <TeamField {...team.field} what="the new layer" />
        <Fieldset className="space-y-1" legend="What do you want to draw?">
          <RadioGroup value={geometryType} onValueChange={setGeometryType} className="space-y-1">
            {GEOMETRY.map(({ value, label, help }) => (
              <Radio
                key={value}
                value={value}
                label={<span className="font-medium text-neutral-900">{label}</span>}
                description={help}
              />
            ))}
          </RadioGroup>
          <p className="text-xs text-neutral-500">A layer holds one kind. It can't be changed.</p>
        </Fieldset>
        <Fieldset
          className="max-w-xl space-y-2"
          legend="Fields"
          aria-describedby="empty-fields-help"
        >
          <p id="empty-fields-help" className="text-xs text-neutral-500">
            What you want to record about each feature. A field without a name is left out, and you
            can add more later.
          </p>
          {fields.length > 0 && (
            <ul aria-label="Fields" className="space-y-2">
              {fields.map((field, index) => {
                const problem = errors.fields?.[field.id];
                const errorId = `empty-field-${field.id}-error`;
                const shown = field.name.trim() || `field ${index + 1}`;
                return (
                  <li key={field.id}>
                    <div className="flex items-start gap-2">
                      <Input
                        aria-label={`Name of field ${index + 1}`}
                        placeholder="Name"
                        value={field.name}
                        autoComplete="off"
                        spellCheck={false}
                        autoFocus={field.id > 0}
                        aria-invalid={problem ? true : undefined}
                        aria-describedby={problem ? errorId : undefined}
                        onChange={(event) => setField(field.id, { name: event.target.value })}
                        className="min-w-0 flex-1"
                      />
                      <div className="w-36 shrink-0 sm:w-44">
                        <Select
                          aria-label={`Type of ${shown}`}
                          options={FIELD_TYPE_OPTIONS}
                          value={field.type}
                          onValueChange={(type) => setField(field.id, { type })}
                        />
                      </div>
                      <IconButton
                        label={`Remove ${shown}`}
                        className="mt-0.5"
                        onClick={() => {
                          setFields((current) => current.filter((item) => item.id !== field.id));
                          addRef.current?.focus();
                        }}
                      >
                        <LuTrash2 className="size-4" aria-hidden />
                      </IconButton>
                    </div>
                    {problem && (
                      <p id={errorId} role="alert" className="mt-1 text-xs text-red-600">
                        {problem}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <Button
            ref={addRef}
            disabled={full}
            onClick={() => {
              const id = nextId.current;
              nextId.current += 1;
              setFields((current) => [...current, { id, name: "", type: "text" }]);
            }}
          >
            <LuPlus className="size-4" aria-hidden />
            Add field
          </Button>
          {full && (
            <p className="text-xs text-neutral-500">A layer has at most {MAX_FIELDS} fields.</p>
          )}
        </Fieldset>
        {status === "failed" || status === "cancelled" ? (
          <Alert
            title={
              status === "failed" ? "The layer could not be made" : "Making the layer was cancelled"
            }
          >
            {job?.error && <p className="whitespace-pre-line">{job.error}</p>}
            <p>
              Nothing was added.{" "}
              <Link href={`/jobs/${jobId}`} className="link-inline">
                Open the job
              </Link>
            </p>
          </Alert>
        ) : (
          error && <Alert title="The layer could not be made">{error}</Alert>
        )}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" busy={sending}>
            Create layer
          </Button>
        </div>
      </form>
    </Card>
  );
}
