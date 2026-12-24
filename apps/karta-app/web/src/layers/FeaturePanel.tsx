/**
 * Layer detail › Data: the selected feature, under the table and the map (D-153, D-198). Every
 * attribute in full, the geometry's type and size, and its actions: zoom to it,
 * copy it as GeoJSON, and Edit (the feature form, which also deletes). The
 * attributes show from the row at once; the geometry comes with the item.
 */
import { type ReactNode, useState } from "react";
import { LuCopy, LuPencil, LuX, LuZoomIn } from "react-icons/lu";
import type { Geometry, ItemRow, LayerAttribute } from "../api/types.ts";
import type { FieldView } from "../fields/format.ts";
import { MarkdownText } from "../fields/MarkdownText.tsx";
import { formatMeasure, measure } from "../map/measure.ts";
import { IconButton, Spinner } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { GeometryIcon } from "./FeatureTable.tsx";
import { type ShownValue, showValue } from "./fieldText.ts";
import { cx } from "./shared.tsx";

export interface PanelFeature {
  id: string | number | null;
  properties: Record<string, unknown> | null;
  geometryType: string | null;
  /** The real geometry, once the item has loaded; null while it loads or for a row without id. */
  geometry: Geometry | null;
  loading: boolean;
  error: string | null;
}

export function featureOf(
  row: ItemRow | null,
): Omit<PanelFeature, "geometry" | "loading" | "error"> {
  return {
    id: row?.id ?? null,
    properties: row?.properties ?? null,
    geometryType: row?.geometryType ?? null,
  };
}

export function FeaturePanel({
  feature,
  attributes,
  fields,
  featureId,
  canEdit,
  readOnly,
  onEdit,
  onZoom,
  onClose,
  files,
  history,
  className,
}: {
  feature: PanelFeature;
  /** In display order, the feature id first. */
  attributes: LayerAttribute[];
  /** How each attribute is named and shown (D-158). */
  fields: readonly FieldView[];
  featureId: string | null;
  canEdit: boolean;
  /** Why it can't be edited, in a line; null when it can. */
  readOnly: ReactNode;
  onEdit: () => void;
  onZoom: (() => void) | null;
  onClose: () => void;
  /** Its photos and files (D-186), above its history. */
  files?: ReactNode;
  /** The feature's own history (D-181), under its attributes. */
  history?: ReactNode;
  className?: string;
}) {
  const geometryType = feature.geometry?.type ?? feature.geometryType;
  const size = formatMeasure(measure(feature.geometry));
  const title = feature.id !== null ? `Feature ${feature.id}` : "Selected row";

  const copy = async () => {
    if (!feature.geometry) return;
    const properties = { ...(feature.properties ?? {}) };
    const geojson = {
      type: "Feature",
      ...(feature.id !== null ? { id: feature.id } : {}),
      properties,
      geometry: feature.geometry,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(geojson, null, 2));
      toast.success("Copied the feature as GeoJSON.");
    } catch {
      toast.error("The browser did not allow copying.");
    }
  };

  return (
    <section
      aria-label={title}
      className={cx(
        "flex min-h-0 flex-col rounded-lg border border-neutral-200 bg-surface",
        className,
      )}
    >
      <header className="flex items-start gap-2 border-b border-neutral-200 px-3 py-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-neutral-900">{title}</h3>
          <p className="flex items-center gap-1.5 text-xs text-neutral-600">
            <GeometryIcon type={geometryType} />
            <span>{geometryType ?? "No geometry"}</span>
            {size && <span className="text-neutral-500">· {size}</span>}
            {feature.loading && <Spinner className="size-3" label="Loading geometry" />}
          </p>
          {readOnly && <p className="text-xs text-neutral-500">{readOnly}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {onZoom && (
            <IconButton label="Zoom to feature" onClick={onZoom}>
              <LuZoomIn className="size-4" aria-hidden />
            </IconButton>
          )}
          <IconButton
            label="Copy as GeoJSON"
            disabled={!feature.geometry}
            onClick={() => void copy()}
          >
            <LuCopy className="size-4" aria-hidden />
          </IconButton>
          {canEdit && feature.id !== null && (
            <IconButton label={`Edit feature ${feature.id}`} onClick={onEdit}>
              <LuPencil className="size-4" aria-hidden />
            </IconButton>
          )}
          <IconButton label="Close feature" onClick={onClose}>
            <LuX className="size-4" aria-hidden />
          </IconButton>
        </div>
      </header>
      {feature.error && <p className="px-3 pt-2 text-xs text-red-700">{feature.error}</p>}
      <div>
        {feature.properties ? (
          <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-x-8 px-3 py-2 text-sm">
            {attributes.map((attribute) => {
              const field = fields.find((item) => item.name === attribute.name);
              const shown = showValue(feature.properties?.[attribute.name], field);
              return (
                <div
                  key={attribute.name}
                  className={cx(
                    "grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4",
                    // Long text gets the whole width.
                    (shown.markdown || shown.whole.length > 120) && "col-span-full",
                  )}
                >
                  <dt
                    className={cx(
                      "truncate py-1 text-xs leading-5",
                      !field?.label && "font-mono",
                      attribute.name === featureId ? "text-primary-700" : "text-neutral-500",
                    )}
                    title={`${attribute.name} · ${attribute.type}`}
                  >
                    {field?.label ?? attribute.name}
                  </dt>
                  <dd
                    className={cx(
                      "min-w-0 py-1",
                      !shown.markdown && "break-all whitespace-pre-wrap",
                      shown.isNull ? "text-neutral-400 italic" : "text-neutral-900",
                    )}
                    title={
                      shown.markdown || shown.stored === shown.whole ? undefined : shown.stored
                    }
                  >
                    {shown.markdown ? (
                      <MarkdownText text={shown.whole} />
                    ) : (
                      <PanelValue key={shown.href} value={shown} />
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        ) : feature.error ? null : (
          <div className="flex justify-center py-6">
            <Spinner label="Loading feature" />
          </div>
        )}
        {files}
        {history}
      </div>
    </section>
  );
}

/** A value in full: an image or a link when the field asks for it (D-159), else text. */
function PanelValue({ value }: { value: ShownValue }) {
  const [broken, setBroken] = useState(false);
  if (!value.href) return <>{value.whole}</>;
  return (
    <a
      href={value.href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded text-link underline focus-visible:outline-2 focus-visible:outline-primary-600"
    >
      {value.image && !broken ? (
        <img
          src={value.image}
          alt={value.whole}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
          className="max-h-48 max-w-full rounded object-contain"
        />
      ) : (
        value.whole
      )}
    </a>
  );
}
