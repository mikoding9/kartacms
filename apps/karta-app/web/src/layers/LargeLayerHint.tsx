/**
 * Says why a large live layer shows slowly or not at all, and offers to publish it
 * (largeLayer.ts has the rule and the words). On the layer's page and after an
 * upload it is a notice; in the map editor, a line under the layer's row. The
 * button starts the same build as Publishing › Publish, with the usual maximum
 * zoom, and only on a click. A layer with row rules is sent to the Publishing tab,
 * whose steps ask about each team (D-055).
 */
import { useEffect, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { isJobActive, ofLayer, POLL_MS, usePolledSWR } from "../activity/shared.tsx";
import { api } from "../api/client.ts";
import type { Job, Layer, LayerBuilds, RowRuleDrop } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { useRowRulesConfirm } from "../permissions/RowRulesDialog.tsx";
import { Alert, Button } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import {
  beingPublishedText,
  buildsKey,
  type LargeLayerFacts,
  largeLayerHint,
} from "./largeLayer.ts";
import { layerMessage } from "./messages.ts";

type HintLayer = Pick<Layer, "id"> & LargeLayerFacts;

export function LargeLayerHint({
  layer,
  variant = "notice",
  subject,
  onReview,
  whoIsSaid = false,
}: {
  /** The page says above who can change the layer: the hint leaves that sentence out. */
  whoIsSaid?: boolean;
  layer: HintLayer;
  /** `line`: small text under a row of the map editor. */
  variant?: "notice" | "line";
  /** Names the layer where several are shown; "This layer" otherwise. */
  subject?: string | undefined;
  /** On the Publishing tab itself: shows its Publish section instead of a link to the tab. */
  onReview?: (() => void) | undefined;
}) {
  const canAdminister = can(useCurrentUser(), "administer");
  const hint = largeLayerHint(layer, canAdminister, subject, whoIsSaid);
  if (!hint) return null;
  return (
    <Offer
      layer={layer}
      text={hint.text}
      action={hint.action}
      variant={variant}
      subject={subject}
      onReview={onReview}
    />
  );
}

const LINE_ACTION = "font-medium text-link underline";

function Offer({
  layer,
  text,
  action,
  variant,
  subject,
  onReview,
}: {
  layer: HintLayer;
  text: string;
  action: "publish" | "review" | "none";
  variant: "notice" | "line";
  subject: string | undefined;
  onReview: (() => void) | undefined;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  // Rules a team got since the page loaded: the server says so, and the dialog asks (D-086).
  const rowRules = useRowRulesConfirm(layer.id, "publish");
  // The builds are for whoever manages the layer (D-169): a build that runs is said, not offered again.
  const builds = usePolledSWR<LayerBuilds>(
    layer.canManage ? buildsKey(layer.id) : null,
    (data) => (data?.activeJob && isJobActive(data.activeJob) ? POLL_MS : 0),
    { matchEvent: ofLayer(layer.id) },
  );
  const job =
    builds.data?.activeJob && isJobActive(builds.data.activeJob) ? builds.data.activeJob : null;

  // When the build ends the layer may have become published: read it again.
  const lastRunning = useRef<string | null>(null);
  const runningId = job?.id ?? null;
  useEffect(() => {
    if (lastRunning.current !== null && lastRunning.current !== runningId) {
      void mutate(`/api/layers/${layer.id}`);
      void mutate("/api/layers");
    }
    lastRunning.current = runningId;
  }, [runningId, layer.id, mutate]);

  async function publish(drop: RowRuleDrop = {}) {
    setBusy(true);
    try {
      const result = await api<{ job: Job }>(`/api/layers/${layer.id}/publish`, {
        method: "POST",
        body: { ...drop },
      });
      // The queued job starts the polling until it is done.
      await mutate(
        buildsKey(layer.id),
        (existing: LayerBuilds | undefined) => ({
          builds: existing?.builds ?? [],
          currentBuildId: existing?.currentBuildId ?? null,
          activeJob: result.job,
        }),
        { revalidate: false },
      );
    } catch (caught) {
      if (rowRules.intercept(caught, publish)) return;
      toast.error(layerMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const line = variant === "line";
  const jobLink = job && (
    <Link href={`/jobs/${job.id}`} className={line ? LINE_ACTION : "font-medium underline"}>
      Open the job
    </Link>
  );
  const control = job ? null : action === "publish" ? (
    line ? (
      <button type="button" className={LINE_ACTION} disabled={busy} onClick={() => void publish()}>
        Publish this layer
      </button>
    ) : (
      <Button variant="primary" busy={busy} onClick={() => void publish()}>
        Publish this layer
      </Button>
    )
  ) : action === "review" ? (
    onReview ? (
      <Button onClick={onReview}>Choose Published</Button>
    ) : (
      <Link
        href={`/layers/${layer.id}/publishing`}
        className={line ? LINE_ACTION : "font-medium underline"}
      >
        Open Publishing
      </Link>
    )
  ) : null;
  const words = job ? beingPublishedText(subject) : text;

  if (line) {
    return (
      <>
        <p role="status" className="mb-1 pl-7 text-xs text-neutral-600">
          {words} {jobLink ?? control}
        </p>
        {rowRules.dialog}
      </>
    );
  }
  return (
    <Alert tone="info">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-80">
          {words} {jobLink}
        </p>
        {control}
      </div>
      {rowRules.dialog}
    </Alert>
  );
}
