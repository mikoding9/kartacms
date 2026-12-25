/**
 * Small pieces shared by the layer screens: cards, a labelled select, badges for a layer's state, and formatting helpers.
 */
import type { ReactNode } from "react";
import { useId } from "react";
import type { IconType } from "react-icons";
import { LuCircleDot, LuImage, LuPentagon, LuShapes, LuSpline } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { TEAMS_KEY } from "../api/access.ts";
import { api } from "../api/client.ts";
import type { Layer, LayerUpdate } from "../api/types.ts";
import { Badge, SelectField as KitSelectField, NumberField } from "../ui/index.tsx";

export const cx = (...classes: (string | false | null | undefined)[]) =>
  classes.filter(Boolean).join(" ");

/** A white card with a heading, used for each section of a screen. */
export function Card({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={title ? headingId : undefined}
      className={cx("rounded-lg border border-neutral-200 bg-surface p-5", className)}
    >
      {(title || actions) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            {title && (
              <h2 id={headingId} className="text-base font-semibold text-neutral-900">
                {title}
              </h2>
            )}
            {description && <div className="mt-1 text-sm text-neutral-600">{description}</div>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** The change event SelectField callers get: the chosen value, as a native select gives it. */
export interface SelectChange {
  target: { value: string };
}

/**
 * A labelled select (the kit's SelectField, Base UI, D-140). Kept with the props
 * of the native select it replaced: `value` and `onChange(event)` with
 * `event.target.value`. A `placeholder` is an option with the value "".
 */
export function SelectField({
  label,
  description,
  error,
  options,
  placeholder,
  className,
  value,
  onChange,
  disabled,
}: {
  label: string;
  description?: ReactNode;
  error?: string | undefined;
  options: { value: string; label: string; picture?: ReactNode }[];
  placeholder?: string;
  className?: string;
  value: string;
  onChange?: (event: SelectChange) => void;
  disabled?: boolean | undefined;
}) {
  const all = placeholder !== undefined ? [{ value: "", label: placeholder }, ...options] : options;
  return (
    <KitSelectField
      label={label}
      description={description}
      error={error}
      options={all}
      value={value}
      disabled={disabled ?? false}
      onValueChange={(next) => onChange?.({ target: { value: next } })}
      {...(className !== undefined && { className })}
    />
  );
}

/**
 * A labelled number (Base UI NumberField, D-140) whose state stays text, so an
 * empty or half-typed value reaches the screen's own validation and message.
 */
export function NumberTextField({
  label,
  value,
  onChange,
  min,
  max,
  disabled = false,
  error,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min?: number;
  max?: number;
  disabled?: boolean | undefined;
  error?: string | undefined;
  className?: string;
}) {
  const id = useId();
  const parsed = Number(value);
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <NumberField
        id={id}
        {...(min !== undefined && { min })}
        {...(max !== undefined && { max })}
        value={value.trim() === "" || !Number.isFinite(parsed) ? null : parsed}
        onValueChange={(next) => onChange(next === null ? "" : String(next))}
        disabled={disabled}
        invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}

export function VisibilityBadge({ visibility }: { visibility: Layer["visibility"] }) {
  return visibility === "public" ? (
    <Badge tone="green">Public</Badge>
  ) : (
    <Badge tone="gray">Private</Badge>
  );
}

/** A non-admin's teams read only the rows a row rule allows (D-083). */
export function RowsLimitedBadge() {
  return (
    <span title="Your teams read only the rows that match a rule.">
      <Badge tone="amber">Rows limited</Badge>
    </span>
  );
}

/** "Remote", and "Proxied" when kartaCMS fetches its tiles (D-091, D-092). */
export function RemoteBadges({ layer }: { layer: Pick<Layer, "sourceType" | "remote"> }) {
  if (layer.sourceType !== "remote") return null;
  return (
    <>
      <Badge tone="blue">Remote</Badge>
      {layer.remote?.proxy && <Badge tone="green">Proxied</Badge>}
    </>
  );
}

export const MODE_LABEL: Record<Layer["mode"], string> = {
  live: "Live",
  cached: "Cached",
  published: "Published",
};

export function ModeBadge({ mode }: { mode: Layer["mode"] }) {
  return <Badge tone="blue">{MODE_LABEL[mode]}</Badge>;
}

/** "country_borders" → "Country borders". */
export function titleFromTableName(table: string): string {
  const words = table
    .replace(/[_\-.]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : table;
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** Points, lines or areas; null for anything else, such as mixed geometry. */
export const geometryIcon = (type: string | null): IconType | null =>
  !type
    ? null
    : type.includes("Polygon")
      ? LuPentagon
      : type.includes("LineString")
        ? LuSpline
        : type.includes("Point")
          ? LuCircleDot
          : null;

/** What a layer is made of, before its title in a list (D-198). The Geometry column has it in words. */
export function LayerIcon({ layer }: { layer: Pick<Layer, "kind" | "geometryType"> }) {
  const Icon = layer.kind === "raster" ? LuImage : (geometryIcon(layer.geometryType) ?? LuShapes);
  return <Icon className="size-4 shrink-0 text-neutral-500" aria-hidden />;
}

export function formatGeometry(type: string | null, srid: number | null): string {
  if (!type) return "—";
  return srid ? `${type} · EPSG:${srid}` : type;
}

export function sourceName(layer: Pick<Layer, "sourceSchema" | "sourceTable">): string {
  if (!layer.sourceTable) return "—";
  return layer.sourceSchema ? `${layer.sourceSchema}.${layer.sourceTable}` : layer.sourceTable;
}

/**
 * Returns a function that puts a changed layer into the SWR cache for its
 * detail and the layers list (bound to the nearest SWRConfig's cache).
 */
export function useStoreLayer(): (layer: Layer) => Promise<void> {
  const { mutate } = useSWRConfig();
  return async (layer: Layer) => {
    await Promise.all([
      mutate(`/api/layers/${layer.id}`, { layer }, { revalidate: false }),
      mutate(
        "/api/layers",
        (current: { layers: Layer[] } | undefined) =>
          current
            ? { layers: current.layers.map((item) => (item.id === layer.id ? layer : item)) }
            : current,
        { revalidate: false },
      ),
    ]);
  };
}

/** Returns a function that changes the layer, and shows it as the server answers it. */
export function usePatchLayer(layer: Layer) {
  const storeLayer = useStoreLayer();
  return async (update: LayerUpdate): Promise<Layer> => {
    const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`, {
      method: "PATCH",
      body: update,
    });
    await storeLayer(result.layer);
    return result.layer;
  };
}

/** Returns a function that reloads everything shown about a layer, after its data was replaced. */
export function useReloadLayerData(layer: Pick<Layer, "id" | "slug">): () => Promise<unknown> {
  const { mutate } = useSWRConfig();
  const layerPrefix = `/api/layers/${encodeURIComponent(layer.id)}`;
  const itemsPrefix = `/ogc/collections/${encodeURIComponent(layer.slug)}/`;
  return () =>
    mutate(
      (key) =>
        typeof key === "string" &&
        (key === layerPrefix ||
          key.startsWith(`${layerPrefix}/`) ||
          key.startsWith(itemsPrefix) ||
          key === "/api/layers" ||
          key === "/api/jobs" ||
          key === "/api/uploads" ||
          key === TEAMS_KEY),
    );
}

/** Whether the caller may delete the layer: a publisher only what came from an upload (D-169). */
export const isDeletable = (
  layer: Pick<Layer, "canManage" | "sourceType">,
  canAdminister: boolean,
): boolean => canAdminister || (layer.canManage && layer.sourceType === "upload");
