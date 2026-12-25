/** What the map editor's Basemap, View and Details drawers hold. */
import type { ReactNode } from "react";
import { LuCrosshair, LuMaximize } from "react-icons/lu";
import type { Basemap } from "../../api/types.ts";
import { optionPicture } from "../../basemaps/BasemapPicture.tsx";
import { MarkdownField } from "../../fields/MarkdownInput.tsx";
import { SelectField } from "../../layers/shared.tsx";
import { Button, TextField } from "../../ui/index.tsx";
import { KeywordsField } from "../../ui/KeywordsField.tsx";
import { basemapValue, type DraftErrors, describeView, type MapDraft } from "../draft.ts";

export function BasemapDrawer({
  draft,
  basemaps,
  readOnly,
  onChange,
}: {
  draft: MapDraft;
  basemaps: Basemap[] | undefined;
  readOnly: boolean;
  onChange: (value: string) => void;
}) {
  const usual = basemaps?.find((basemap) => basemap.isDefault);
  const options = [
    {
      value: "",
      label: usual ? `Instance default (${usual.name})` : "Instance default",
      picture: optionPicture(usual),
    },
    ...(basemaps ?? []).map((basemap) => ({
      value: basemap.id,
      label: basemap.name,
      picture: optionPicture(basemap),
    })),
    { value: "none", label: "None" },
  ];
  return (
    <SelectField
      label="Basemap"
      disabled={readOnly}
      value={basemapValue(draft)}
      options={options}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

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
  readOnly,
  onChange,
}: {
  draft: MapDraft;
  savedSlug: string;
  errors: DraftErrors;
  slugTaken: string | null;
  thumbnail: string | null;
  readOnly: boolean;
  onChange: (change: Partial<MapDraft>) => void;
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
            <p className="text-xs text-neutral-500">
              Taken from the map each time you save. The catalogue shows it while the map is public.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
