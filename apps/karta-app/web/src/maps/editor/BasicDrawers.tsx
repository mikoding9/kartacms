/** What the map editor's View and Details drawers hold. */
import { type ReactNode, useId, useRef, useState } from "react";
import { LuCrosshair, LuMaximize, LuRotateCcw, LuUpload } from "react-icons/lu";
import { ApiError } from "../../api/client.ts";
import { MarkdownField } from "../../fields/MarkdownInput.tsx";
import { THUMBNAIL_ACCEPT } from "../../map/thumbnail.ts";
import { Button, TextField } from "../../ui/index.tsx";
import { KeywordsField } from "../../ui/KeywordsField.tsx";
import { type DraftErrors, describeView, type MapDraft } from "../draft.ts";

export function ViewDrawer({
  draft,
  saved,
  onUseCurrent,
  onFit,
  children,
}: {
  draft: MapDraft;
  saved: MapDraft;
  onUseCurrent: () => void;
  onFit: () => void;
  /** Saved views and limits. */
  children?: ReactNode;
}) {
  const changed = JSON.stringify(draft.view) !== JSON.stringify(saved.view);
  return (
    <div className="space-y-6">
      <section aria-labelledby="map-view-heading" className="space-y-2">
        <h3 id="map-view-heading" className="text-sm font-semibold text-neutral-900">
          Opening view
        </h3>
        <p className="text-sm text-neutral-700" data-testid="map-view">
          {describeView(draft.view)}
        </p>
        {changed && <p className="text-xs text-neutral-500">Saved: {describeView(saved.view)}</p>}
        <div className="flex flex-wrap gap-2">
          <Button onClick={onUseCurrent}>
            <LuCrosshair className="size-4" aria-hidden />
            Use current view
          </Button>
          <Button onClick={onFit}>
            <LuMaximize className="size-4" aria-hidden />
            Fit to layers
          </Button>
        </div>
        <p className="text-xs text-neutral-500">
          Visitors open the map at this view. Moving around here doesn't change it. “Fit to layers”
          follows the layers’ extent as it changes.
        </p>
      </section>
      {children}
    </div>
  );
}

export function DetailsDrawer({
  draft,
  savedSlug,
  errors,
  slugTaken,
  thumbnail,
  thumbnailChosen = false,
  readOnly,
  onChange,
  onUsePicture,
  onAutomaticPicture,
}: {
  draft: MapDraft;
  savedSlug: string;
  errors: DraftErrors;
  slugTaken: string | null;
  thumbnail: string | null;
  /** The picture is one that someone chose, which a save keeps (D-230). */
  thumbnailChosen?: boolean;
  readOnly: boolean;
  onChange: (change: Partial<MapDraft>) => void;
  /** Sends a picture of the author's own; rejects with why it can't be used. */
  onUsePicture?: ((file: File) => Promise<void>) | undefined;
  /** Takes the chosen picture off, for the one taken from the map. */
  onAutomaticPicture?: (() => Promise<void>) | undefined;
}) {
  return (
    <div className="space-y-3">
      <TextField
        label="Title"
        value={draft.title}
        maxLength={200}
        error={errors.title}
        onChange={(event) => onChange({ title: event.target.value })}
      />
      <TextField
        label="Slug"
        value={draft.slug}
        maxLength={100}
        spellCheck={false}
        className="font-mono"
        error={errors.slug ?? slugTaken ?? undefined}
        description={
          draft.slug.trim() !== savedSlug
            ? `Links with the old slug (${savedSlug}) stop working once you save. There are no redirects.`
            : "Part of the map's address, e.g. its style URL."
        }
        onChange={(event) => onChange({ slug: event.target.value })}
      />
      <MarkdownField
        label="Description"
        description="You can use Markdown, e.g. **bold**, lists and links. Lists of maps show the first line."
        value={draft.description}
        error={errors.description}
        disabled={readOnly}
        onChange={(description) => onChange({ description })}
      />
      <KeywordsField
        value={draft.keywords}
        disabled={readOnly}
        description="Help people find the map in the catalogue. Press Enter or type a comma after each."
        onChange={(keywords) => onChange({ keywords })}
      />
      {(thumbnail || !readOnly) && (
        <div className="space-y-1">
          <p className="text-sm font-medium text-neutral-800">Thumbnail</p>
          {thumbnail && (
            <img
              src={thumbnail}
              alt="Thumbnail of the map"
              className="aspect-[16/10] w-40 rounded-md border border-neutral-200 object-cover"
            />
          )}
          {!readOnly && (
            <ThumbnailChoice
              chosen={thumbnailChosen}
              onUsePicture={onUsePicture}
              onAutomaticPicture={onAutomaticPicture}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** The picture taken from the map, or one of the author's own (D-230). */
function ThumbnailChoice({
  chosen,
  onUsePicture,
  onAutomaticPicture,
}: {
  chosen: boolean;
  onUsePicture: ((file: File) => Promise<void>) | undefined;
  onAutomaticPicture: (() => Promise<void>) | undefined;
}) {
  const input = useRef<HTMLInputElement>(null);
  const noteId = useId();
  const [busy, setBusy] = useState<"own" | "automatic" | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  async function run(what: "own" | "automatic", work: () => Promise<void>) {
    setBusy(what);
    setFailed(null);
    try {
      await work();
    } catch (problem) {
      setFailed(
        problem instanceof ApiError || problem instanceof Error
          ? problem.message
          : "The picture could not be changed. Try again.",
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-2">
      <p id={noteId} className="text-xs text-neutral-500">
        {chosen
          ? "Your own picture. Saving the map doesn't change it. The catalogue shows it while the map is public."
          : "Taken from the map each time you save. The catalogue shows it while the map is public."}
      </p>
      {onUsePicture && (
        <div className="flex flex-wrap gap-2">
          <input
            ref={input}
            type="file"
            accept={THUMBNAIL_ACCEPT}
            hidden
            aria-label="A picture for the thumbnail"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void run("own", () => onUsePicture(file));
            }}
          />
          <Button
            busy={busy === "own"}
            disabled={busy !== null}
            aria-describedby={noteId}
            onClick={() => input.current?.click()}
          >
            {busy !== "own" && <LuUpload className="size-4" aria-hidden />}
            {chosen ? "Use another picture" : "Use a picture"}
          </Button>
          {chosen && onAutomaticPicture && (
            <Button
              busy={busy === "automatic"}
              disabled={busy !== null}
              onClick={() => void run("automatic", onAutomaticPicture)}
            >
              {busy !== "automatic" && <LuRotateCcw className="size-4" aria-hidden />}
              Back to the automatic picture
            </Button>
          )}
        </div>
      )}
      {onUsePicture && !chosen && (
        <p className="text-xs text-neutral-500">
          PNG, JPEG or WebP. It is cut to the thumbnail's shape, 16 to 10, around its middle.
        </p>
      )}
      {failed && (
        <p role="alert" className="text-xs text-red-600">
          {failed}
        </p>
      )}
    </div>
  );
}
