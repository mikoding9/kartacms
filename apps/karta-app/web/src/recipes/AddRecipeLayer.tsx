/**
 * Add layer › From other layers (D-253): a source, steps, a title and a team. The
 * worker makes the layer as a `recipe_run` job; the form follows it and opens the layer.
 */
import { useEffect, useState } from "react";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import {
  isJobActive,
  JobProgress,
  JobStatusBadge,
  jobRefreshInterval,
  progressInJob,
  usePolledSWR,
} from "../activity/shared.tsx";
import { api } from "../api/client.ts";
import type { Job } from "../api/types.ts";
import { layerMessage } from "../layers/messages.ts";
import { Card } from "../layers/shared.tsx";
import { Alert, Button, EmptyState, Spinner, TextField } from "../ui/index.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { hasLimit, StorageLine, useStorage } from "../uploads/storage.tsx";
import { TeamField, type TeamOptions, useTeamChoice, WithTeams } from "../uploads/TeamField.tsx";
import { type RecipeLayers, useRecipeLayers } from "./api.ts";
import { draftOf } from "./draft.ts";
import { FollowField } from "./FollowField.tsx";
import { OpenRecipeFile } from "./OpenRecipeFile.tsx";
import { RecipeEditor } from "./RecipeEditor.tsx";
import { RecipeResult } from "./RecipeResult.tsx";
import { useRecipeForm } from "./useRecipeForm.ts";
import { cutTitle } from "./words.ts";

const EMPTY = { source: "", steps: [] };

export function AddRecipeLayer() {
  const available = useRecipeLayers();
  if (available.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading layers" />
      </div>
    );
  }
  if (available.error) {
    return <Alert title="The layers could not be loaded">{available.error.message}</Alert>;
  }
  if (available.layers.length === 0) {
    return (
      <EmptyState title="No layers to start from">
        A recipe needs a layer that you may export whole. Upload a file first, or ask an admin for
        access.
      </EmptyState>
    );
  }
  return (
    <WithTeams>{(options) => <RecipeForm options={options} available={available} />}</WithTeams>
  );
}

function RecipeForm({ options, available }: { options: TeamOptions; available: RecipeLayers }) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const team = useTeamChoice(options);
  const form = useRecipeForm(EMPTY, available);
  /** Null: the title that follows the recipe. */
  const [typedTitle, setTypedTitle] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | undefined>();
  const [follow, setFollow] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const { storage } = useStorage();
  const [jobId, setJobId] = useState<string | null>(null);
  const title = typedTitle ?? form.title;

  const { data, error: jobError } = usePolledSWR<{ job: Job }>(
    jobId ? `/api/jobs/${encodeURIComponent(jobId)}` : null,
    jobRefreshInterval,
    { matchEvent: (event) => event.id === jobId, progressIn: progressInJob },
  );
  const job = jobId && data?.job.id === jobId ? data.job : null;
  const status = job?.status;
  const failed = status === "failed" || status === "cancelled";
  const layerId = status === "succeeded" ? (job?.layerIds[0] ?? job?.layerId ?? null) : null;
  const guard = useUnsavedChangesGuard(
    form.changed && !sending && (jobId === null || failed),
    "The recipe isn't used yet. It is lost if you leave.",
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the job ends well.
  useEffect(() => {
    if (status !== "succeeded") return;
    void mutate("/api/layers");
    void mutate("/api/jobs");
    navigate(layerId ? `/layers/${layerId}` : "/layers");
  }, [status, layerId]);

  async function submit() {
    setError(null);
    const recipe = form.ready();
    const titled = title.trim() !== "";
    // Without a recipe there is no title to suggest: the steps say what is missing.
    setTitleError(titled || !recipe ? undefined : "Enter a title.");
    const teamFits = team.check();
    if (!recipe || !titled || !teamFits) return;
    setSending(true);
    try {
      const result = await api<{ job: Job }>("/api/recipes", {
        method: "POST",
        body: {
          title: title.trim(),
          ...(team.team && { teamId: team.team.id }),
          recipe,
          follow,
        },
      });
      await mutate(`/api/jobs/${result.job.id}`, result, { revalidate: false });
      void mutate("/api/jobs");
      setJobId(result.job.id);
    } catch (caught) {
      if (team.refuse(caught) || form.refuse(caught)) return;
      setError(layerMessage(caught));
    } finally {
      setSending(false);
    }
  }

  // Until the page moves on, or the job failed: then the form is back as it was.
  if (jobId && !failed) {
    return (
      <Card title="From other layers">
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

  return (
    <div
      ref={form.formRef}
      className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]"
    >
      <RecipeEditor
        {...form.editor}
        startAction={
          <OpenRecipeFile
            available={available}
            replaces={form.changed}
            onOpen={(fileTitle, recipe) => {
              form.open(draftOf(recipe, available.byId, available.manifests));
              setTypedTitle(cutTitle(fileTitle));
              setTitleError(undefined);
            }}
          />
        }
      />
      {form.draft.source !== "" && (
        <>
          <div className="lg:sticky lg:top-4 lg:row-span-2">
            <RecipeResult {...form.result} />
          </div>
          <Card title="The new layer">
            <div className="space-y-5">
              <TextField
                label="Title"
                className="max-w-xl"
                value={title}
                maxLength={200}
                error={titleError}
                description={typedTitle === null ? "Suggested from the recipe." : undefined}
                onChange={(event) => {
                  setTypedTitle(event.target.value);
                  setTitleError(undefined);
                }}
              />
              <TeamField {...team.field} what="the new layer" made />
              <FollowField checked={follow} onChange={setFollow} />
              <p className="text-xs text-neutral-500">
                It is private at first. You can style it, share it and put it on maps like any other
                layer.
              </p>
              {hasLimit(storage) && (
                <div>
                  <StorageLine storage={storage} />
                  <p className="text-xs text-neutral-500">
                    The new layer counts for{" "}
                    {storage?.limit != null && storage.installation
                      ? "both"
                      : storage?.installation
                        ? "the installation's storage"
                        : "your storage"}
                    : its table with its indexes, about 40 KB at the least.
                  </p>
                </div>
              )}
              {failed ? (
                <Alert
                  title={
                    status === "failed"
                      ? "The layer could not be made"
                      : "Making the layer was cancelled"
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
              {form.checkError && !error && (
                <Alert tone="warning" title="The recipe could not be checked">
                  {form.checkError.message}
                </Alert>
              )}
              <div className="flex justify-end">
                <Button variant="primary" busy={sending} onClick={() => void submit()}>
                  Create layer
                </Button>
              </div>
            </div>
          </Card>
        </>
      )}
      {guard.dialog}
    </div>
  );
}
