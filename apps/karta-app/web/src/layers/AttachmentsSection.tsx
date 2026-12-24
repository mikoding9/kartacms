/**
 * Layer detail › Overview › Photos and files (D-186), for whoever manages an uploaded
 * layer: whether its features can have them, and whether only signed-in people who
 * read the layer see them. A schedule that loads a file rules them out, and says so.
 * Many are added from a zip (D-190): the way there, and what the last imports did.
 */
import { useId, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { type ApiError, api } from "../api/client.ts";
import type { Layer, LayerSchedule, LayerUpdate } from "../api/types.ts";
import { filesText } from "../attachments/files.ts";
import { formatBytes } from "../fields/bytes.ts";
import { ImportsOfLayer } from "../photoImport/ImportList.tsx";
import { ConfirmDialog, Switch } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { layerAudience, useAttachmentSummary } from "./attachmentSummary.ts";
import { layerMessage } from "./messages.ts";
import { buildsKey } from "./PublishingTab.tsx";
import { scheduleKey } from "./schedule.ts";
import { Card, useStoreLayer } from "./shared.tsx";

export function AttachmentsSection({ layer }: { layer: Layer }) {
  const { mutate } = useSWRConfig();
  const storeLayer = useStoreLayer();
  const summary = useAttachmentSummary(layer.id);
  const schedule = useSWR<{ schedule: LayerSchedule | null }, ApiError>(scheduleKey(layer.id));
  const [asking, setAsking] = useState<"on" | "open" | null>(null);
  const [busy, setBusy] = useState(false);
  const helpId = useId();
  const privateHelpId = useId();

  const enabled = layer.attachments?.enabled === true;
  const isPrivate = layer.attachments?.private === true;
  const count = summary.data?.count ?? 0;
  const loadsFile = !!schedule.data?.schedule?.url;
  const blocked = !enabled && loadsFile;

  async function save(attachments: NonNullable<LayerUpdate["attachments"]>, done: string) {
    setBusy(true);
    try {
      const answer = await api<{ layer: Layer }>(`/api/layers/${encodeURIComponent(layer.id)}`, {
        method: "PATCH",
        body: { attachments } satisfies LayerUpdate,
      });
      await storeLayer(answer.layer);
      toast.success(done);
      void summary.mutate();
      // A published layer may be built again, for its popups.
      if (attachments.enabled && layer.mode === "published") void mutate(buildsKey(layer.id));
    } catch (caught) {
      toast.error(layerMessage(caught), "The setting could not be changed");
      void schedule.mutate();
    } finally {
      setBusy(false);
      setAsking(null);
    }
  }

  const audience = layerAudience(layer);

  return (
    <Card title="Photos and files" description="Photos and PDFs on the layer's features.">
      <div className="space-y-4">
        <div>
          <Switch
            label="Features can have photos and files"
            checked={enabled}
            disabled={busy || blocked}
            aria-describedby={helpId}
            onCheckedChange={(next) => {
              if (next) setAsking("on");
              else void save({ enabled: false }, "Photos and files are off. Nothing was deleted.");
            }}
          />
          <p id={helpId} className="mt-1 text-xs text-neutral-600">
            {blocked
              ? "This layer reloads its data from an address, and each reload would remove them. To turn this on, remove the schedule under Keep up to date first."
              : enabled
                ? "Whoever may edit a feature can add them, under Data. Turning this off hides them and deletes nothing."
                : "Whoever may edit a feature can then add them, under Data."}
          </p>
        </div>
        <div>
          <Switch
            label="Keep photos and files private"
            checked={isPrivate}
            disabled={busy}
            aria-describedby={privateHelpId}
            onCheckedChange={(next) => {
              if (!next && (enabled || count > 0)) setAsking("open");
              else
                void save(
                  { private: next },
                  next ? "Photos and files are private now." : "Photos and files follow the layer.",
                );
            }}
          />
          <p id={privateHelpId} className="mt-1 text-xs text-neutral-600">
            {isPrivate
              ? "Only signed-in people who can read this layer themselves see them: not visitors, and nobody through a shared map or a map's key."
              : `Off: they follow the layer. ${audience}`}
          </p>
        </div>
        <p className="text-sm text-neutral-700">
          {summary.data
            ? count === 0
              ? "No photos or files yet."
              : `${filesText(count)}, ${formatBytes(summary.data.bytes)}${enabled ? "." : ", hidden while this is off."}`
            : summary.error
              ? "How many there are could not be loaded."
              : "Counting…"}
        </p>
        <ImportsOfLayer layerId={layer.id} canAdd={enabled} />
      </div>

      <ConfirmDialog
        open={asking === "on"}
        onOpenChange={(open) => !open && !busy && setAsking(null)}
        title="Turn on photos and files?"
        confirmLabel="Turn on"
        busy={busy}
        onConfirm={() => void save({ enabled: true }, "Features can have photos and files now.")}
      >
        <div className="space-y-2">
          <p>
            Replacing the layer's file later removes all its photos and files. Editing features and
            changing fields keeps them.
          </p>
          <p>A schedule that loads a file can't be set up while this is on.</p>
          {count > 0 && <p>{filesText(count)} from before will show again.</p>}
          <p>
            {isPrivate ? "Only signed-in people who can read this layer will see them." : audience}
          </p>
          {layer.mode === "published" && (
            <p>The layer may be built again once, so that its popups can show them.</p>
          )}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === "open"}
        onOpenChange={(open) => !open && !busy && setAsking(null)}
        title="Show photos and files to others?"
        confirmLabel="Stop keeping them private"
        busy={busy}
        onConfirm={() => void save({ private: false }, "Photos and files follow the layer.")}
      >
        <p>
          {count > 0 && `This layer has ${filesText(count)}. `}
          {audience}
        </p>
      </ConfirmDialog>
    </Card>
  );
}
