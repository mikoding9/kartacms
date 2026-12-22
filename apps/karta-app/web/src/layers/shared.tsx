/**
 * Small pieces shared by the layer screens: cards, a native select styled like
 * the UI kit, badges for a layer's state, and formatting helpers.
 */
import type { ReactNode, SelectHTMLAttributes } from "react";
import { useId } from "react";
import { useSWRConfig } from "swr";
import type { Layer } from "../api/types.ts";
import { Badge } from "../ui/index.tsx";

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

const CONTROL =
  "w-full rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm text-neutral-900 " +
  "focus:border-primary-600 focus:outline-2 focus:outline-primary-600/30 disabled:bg-neutral-50";

/** A labelled native `<select>` styled like the kit's text fields. */
export function SelectField({
  label,
  description,
  error,
  options,
  placeholder,
  className,
  ...select
}: {
  label: string;
  description?: ReactNode;
  error?: string | undefined;
  options: { value: string; label: string }[];
  placeholder?: string;
  className?: string;
} & Omit<SelectHTMLAttributes<HTMLSelectElement>, "className">) {
  const id = useId();
  const descriptionId = `${id}-description`;
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <select
        id={id}
        className={cx(CONTROL, error && "border-red-500")}
        aria-invalid={error ? true : undefined}
        aria-describedby={description ? descriptionId : undefined}
        {...select}
      >
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {description && (
        <p id={descriptionId} className="text-xs text-neutral-500">
          {description}
        </p>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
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

/** A non-admin's role reads only the rows a row rule allows (D-083). */
export function RowsLimitedBadge() {
  return (
    <span title="Your role reads only the rows that match a rule.">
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

const MODE_LABEL: Record<Layer["mode"], string> = {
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
