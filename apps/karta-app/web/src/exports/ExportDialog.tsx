/**
 * The Export dialog (D-097 to D-100): format, coordinate system, area, filters
 * and attributes, with a feature estimate against the limit. Exporting starts a
 * job; the file shows up on My exports. An uploaded raster offers only its
 * Web Mercator COG, downloaded at once without a job (D-105).
 */
import { Dialog } from "@base-ui/react/dialog";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { LuDownload, LuPlus, LuX } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type {
  ExportEstimate,
  ExportFormat,
  ExportJson,
  ExportRequest,
  Layer,
  LayerAttribute,
} from "../api/types.ts";
import { FilterControl } from "../layers/FilterControl.tsx";
import { type ColumnFilter, type Filters, filterInput } from "../layers/items.ts";
import { cx, SelectField } from "../layers/shared.tsx";
import { cogDownloadUrl, isUploadedRaster } from "../raster/raster.ts";
import { Alert, Button, Spinner } from "../ui/index.tsx";
import { showToast } from "../ui/toast.tsx";
import {
  type BBox,
  crsOptions,
  type ExportDraft,
  estimateBody,
  exportAttributes,
  exportRequest,
  exportsKey,
  FORMATS,
  featureIdOf,
  fixedWgs84,
  longShapefileNames,
  OTHER_CRS,
  WGS84,
} from "./formats.ts";

const BoxMap = lazy(() => import("./BoxMap.tsx").then((module) => ({ default: module.BoxMap })));

/** How long changes to the area or filters settle before the estimate is asked again. */
export const ESTIMATE_DELAY_MS = 400;

const MESSAGES: Record<string, string> = {
  too_many_exports:
    "You have 3 exports still running. Wait for one to finish, or cancel one in My exports.",
  export_not_allowed: "You may not export this layer.",
  not_exportable: "This layer cannot be exported.",
};

const toMessage = (error: unknown) =>
  error instanceof ApiError
    ? (MESSAGES[error.code] ?? error.message)
    : "Something went wrong. Try again.";

const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? "feature" : "features"}`;

export function ExportDialog({
  layer,
  open,
  onOpenChange,
  initialFilters,
}: {
  layer: Layer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The Data tab's filters, for "Export these rows". */
  initialFilters?: Filters;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 flex max-h-[calc(100vh-2rem)] w-[min(44rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-surface shadow-xl">
          <div className="border-b border-neutral-200 px-5 py-4">
            <Dialog.Title className="text-base font-semibold text-neutral-900">
              Export “{layer.title}”
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-neutral-600">
              {isUploadedRaster(layer)
                ? "The raster as one file."
                : "A file of the layer's data, made in the background."}
            </Dialog.Description>
          </div>
          {open && isUploadedRaster(layer) ? (
            <RasterExport layer={layer} onDone={() => onOpenChange(false)} />
          ) : (
            open && (
              <ExportForm
                layer={layer}
                initialFilters={initialFilters ?? {}}
                onDone={() => onOpenChange(false)}
              />
            )
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Rasters: the build's COG, through the signed-URL redirect (D-105). */
function RasterExport({ layer, onDone }: { layer: Layer; onDone: () => void }) {
  return (
    <>
      <div className="space-y-3 px-5 py-4">
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-neutral-800">Format</legend>
          <label className="flex items-start gap-2 rounded-md border border-primary-600 bg-primary-50/50 p-3 text-sm">
            <input
              type="radio"
              name="raster-format"
              className="mt-0.5 accent-primary-600"
              checked
              readOnly
            />
            <span>
              <span className="block font-medium text-neutral-900">
                Cloud-Optimized GeoTIFF (Web Mercator)
              </span>
              <span className="block text-xs text-neutral-600">
                For QGIS and most GIS tools. Clipping and other systems come later.
              </span>
            </span>
          </label>
        </fieldset>
      </div>
      <div className="flex justify-end gap-2 border-t border-neutral-200 px-5 py-3">
        <Dialog.Close render={<Button variant="secondary" />}>Cancel</Dialog.Close>
        <a
          href={cogDownloadUrl(layer.id)}
          onClick={onDone}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary-600 px-3 py-1.5 text-sm font-medium text-on-primary hover:bg-primary-700"
        >
          <LuDownload className="size-4" aria-hidden />
          Download
        </a>
      </div>
    </>
  );
}

function ExportForm({
  layer,
  initialFilters,
  onDone,
}: {
  layer: Layer;
  initialFilters: Filters;
  onDone: () => void;
}) {
  const { mutate } = useSWRConfig();
  const attributes = useMemo(() => exportAttributes(layer).map((a) => a.name), [layer]);
  const featureId = featureIdOf(layer);
  const [format, setFormat] = useState<ExportFormat>("gpkg");
  const [crs, setCrs] = useState(WGS84);
  const [otherCrs, setOtherCrs] = useState("");
  const [area, setArea] = useState<"all" | "box">("all");
  const [boxText, setBoxText] = useState<string[]>(() =>
    (layer.extent ?? [-180, -90, 180, 90]).map((value) => String(Math.round(value * 1e5) / 1e5)),
  );
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const [chosen, setChosen] = useState<string[]>(attributes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const box = boxText.map((text) => (text.trim() === "" ? null : Number(text)));
  const draft: ExportDraft = {
    format,
    crs,
    otherCrs,
    area,
    box,
    filters,
    attributes: chosen,
  };
  const built = exportRequest(draft, attributes);
  const request = "request" in built ? built.request : null;
  const estimate = useEstimate(layer.id, request);

  const longNames = format === "shapefile" ? longShapefileNames(chosen) : [];
  const known = estimate.exact ?? estimate.data?.estimated ?? null;
  const limit = estimate.data?.limit ?? null;
  const overLimit = known !== null && limit !== null && known > limit;
  const problem =
    "problem" in built
      ? built.problem
      : overLimit
        ? `More than the limit of ${count(limit)}. Narrow the area or the filters.`
        : null;

  async function submit() {
    if (!request) return;
    setBusy(true);
    setError(null);
    try {
      await api<{ export: ExportJson }>(`/api/layers/${encodeURIComponent(layer.id)}/exports`, {
        method: "POST",
        body: request,
      });
      void mutate(exportsKey(false));
      showToast(
        <>
          Export started. You'll find it in{" "}
          <Link href="/exports" className="font-medium underline">
            My exports
          </Link>
          .
        </>,
      );
      onDone();
    } catch (caught) {
      setError(toMessage(caught));
      setBusy(false);
    }
  }

  const fixed = fixedWgs84(format);
  return (
    <form
      noValidate
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !problem) void submit();
      }}
    >
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-4">
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-neutral-800">Format</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {FORMATS.map((item) => (
              <label
                key={item.value}
                className={cx(
                  "flex cursor-pointer items-start gap-3 rounded-md border p-3",
                  format === item.value
                    ? "border-primary-600 bg-primary-50/50"
                    : "border-neutral-200",
                )}
              >
                <input
                  type="radio"
                  name="export-format"
                  value={item.value}
                  checked={format === item.value}
                  onChange={() => setFormat(item.value)}
                  className="mt-0.5 accent-primary-600"
                />
                <span>
                  <span className="block text-sm font-medium text-neutral-900">{item.label}</span>
                  <span className="block text-xs text-neutral-600">{item.help}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="space-y-2">
          <SelectField
            label="Coordinate system"
            className="max-w-sm"
            value={fixed ? WGS84 : crs}
            disabled={fixed}
            description={fixed ? "GeoJSON and KML are always WGS84." : undefined}
            options={[
              ...crsOptions(layer, estimate.data?.extraCrs),
              { value: OTHER_CRS, label: "Other EPSG code…" },
            ]}
            onChange={(event) => setCrs(event.target.value)}
          />
          {!fixed && crs === OTHER_CRS && (
            <label className="flex max-w-sm flex-col gap-1">
              <span className="text-sm font-medium text-neutral-800">EPSG code</span>
              <input
                type="text"
                inputMode="numeric"
                placeholder="e.g. 25832"
                value={otherCrs}
                onChange={(event) => setOtherCrs(event.target.value)}
                className="rounded-md border border-neutral-300 px-3 py-1.5 text-sm"
              />
            </label>
          )}
          {longNames.length > 0 && (
            <Alert tone="warning">
              Shapefile cuts attribute names to 10 characters. These change:{" "}
              <span className="font-mono">{longNames.join(", ")}</span>.
            </Alert>
          )}
        </div>

        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium text-neutral-800">Area</legend>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="export-area"
                checked={area === "all"}
                onChange={() => setArea("all")}
                className="accent-primary-600"
              />
              Whole layer
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="export-area"
                checked={area === "box"}
                onChange={() => setArea("box")}
                className="accent-primary-600"
              />
              A box
            </label>
          </div>
          {area === "box" && (
            <>
              <div className="grid grid-cols-4 gap-2">
                {(["West", "South", "East", "North"] as const).map((edge, index) => (
                  <label key={edge} className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-neutral-700">{edge}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={boxText[index] ?? ""}
                      onChange={(event) =>
                        setBoxText((current) =>
                          current.map((text, i) => (i === index ? event.target.value : text)),
                        )
                      }
                      className="rounded-md border border-neutral-300 px-2 py-1 font-mono text-sm"
                    />
                  </label>
                ))}
              </div>
              <p className="text-xs text-neutral-500">
                In WGS84 degrees. Draw it on the map, or type it.
              </p>
              <Suspense
                fallback={
                  <div className="flex h-56 items-center justify-center">
                    <Spinner label="Loading map" />
                  </div>
                }
              >
                <BoxMap
                  slug={layer.slug}
                  box={"problem" in built || !request?.area ? null : request.area.bbox}
                  onChange={(next: BBox) => setBoxText(next.map(String))}
                />
              </Suspense>
            </>
          )}
        </fieldset>

        <FilterRows layer={layer} filters={filters} onChange={setFilters} />

        <fieldset>
          <legend className="mb-2 text-sm font-medium text-neutral-800">Attributes</legend>
          <div className="mb-2 flex gap-2 text-xs">
            <button
              type="button"
              className="text-link hover:underline"
              onClick={() => setChosen(attributes)}
            >
              All
            </button>
            <button
              type="button"
              className="text-link hover:underline"
              onClick={() => setChosen(attributes.filter((name) => name === featureId))}
            >
              None
            </button>
          </div>
          <div className="grid gap-1 sm:grid-cols-2">
            {attributes.map((name) => {
              const isId = name === featureId;
              return (
                <label key={name} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={isId || chosen.includes(name)}
                    disabled={isId}
                    onChange={(event) =>
                      setChosen((current) =>
                        event.target.checked
                          ? [...current, name]
                          : current.filter((item) => item !== name),
                      )
                    }
                    className="size-4 accent-primary-600"
                  />
                  <span className="font-mono">{name}</span>
                  {isId && (
                    <span className="text-xs text-neutral-500">feature id, always kept</span>
                  )}
                </label>
              );
            })}
          </div>
        </fieldset>
      </div>

      <div className="space-y-3 border-t border-neutral-200 px-5 py-4">
        <EstimateLine estimate={estimate} enabled={request !== null} />
        {problem && <p className="text-sm text-red-700">{problem}</p>}
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end gap-2">
          <Dialog.Close render={<Button variant="secondary" />}>Cancel</Dialog.Close>
          <Button type="submit" variant="primary" busy={busy} disabled={problem !== null}>
            Export
          </Button>
        </div>
      </div>
    </form>
  );
}

const emptyFilter = (attribute: LayerAttribute | undefined): ColumnFilter => ({
  op: attribute && filterInput(attribute) === "text" ? "contains" : "eq",
  value: "",
});

/** The Data tab's filters, one row per attribute: eq, or contains for text (D-090). */
function FilterRows({
  layer,
  filters,
  onChange,
}: {
  layer: Layer;
  filters: Filters;
  onChange: (filters: Filters) => void;
}) {
  const filterable = exportAttributes(layer).filter((a) => filterInput(a) !== null);
  const used = Object.keys(filters);
  const unused = filterable.filter((a) => !used.includes(a.name));
  const rename = (from: string, to: string) => {
    const next: Filters = {};
    for (const [name, filter] of Object.entries(filters)) {
      // A new attribute may not take the old one's operator: start it empty.
      if (name === from) next[to] = emptyFilter(filterable.find((a) => a.name === to));
      else next[name] = filter;
    }
    onChange(next);
  };
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium text-neutral-800">Filters</legend>
      {used.length === 0 && <p className="mb-2 text-sm text-neutral-500">All rows.</p>}
      <ul className="space-y-2">
        {Object.entries(filters).map(([name, filter]) => {
          const attribute = filterable.find((a) => a.name === name);
          if (!attribute) return null;
          return (
            <li key={name} className="flex items-start gap-2">
              <select
                aria-label="Attribute"
                value={name}
                onChange={(event) => rename(name, event.target.value)}
                className="rounded border border-neutral-300 bg-surface px-2 py-1 text-xs"
              >
                {[attribute, ...unused].map((a) => (
                  <option key={a.name} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </select>
              <div className="flex-1">
                <FilterControl
                  attribute={attribute}
                  filter={filter}
                  onChange={(next) => onChange({ ...filters, [name]: next })}
                />
              </div>
              <Button
                variant="ghost"
                className="px-1.5 py-1"
                aria-label={`Remove filter on ${name}`}
                onClick={() => {
                  const next = { ...filters };
                  delete next[name];
                  onChange(next);
                }}
              >
                <LuX className="size-4" aria-hidden />
              </Button>
            </li>
          );
        })}
      </ul>
      {unused.length > 0 && (
        <Button
          className="mt-2"
          onClick={() => {
            const first = unused[0];
            if (!first) return;
            onChange({ ...filters, [first.name]: emptyFilter(first) });
          }}
        >
          <LuPlus className="size-4" aria-hidden />
          Add a filter
        </Button>
      )}
    </fieldset>
  );
}

interface EstimateState {
  data: ExportEstimate | null;
  exact: number | null;
  error: string | null;
  loading: boolean;
  counting: boolean;
  countExactly: () => void;
}

/** The estimate for the current area and filters, asked once they settle; "Count exactly" on request. */
function useEstimate(layerId: string, request: ExportRequest | null): EstimateState {
  const body = request ? estimateBody(request) : null;
  // The count depends on the area and filters only.
  const key = body ? JSON.stringify({ area: body.area, filters: body.filters }) : null;
  const url = `/api/layers/${encodeURIComponent(layerId)}/exports/estimate`;
  const [result, setResult] = useState<{
    key: string;
    data?: ExportEstimate;
    error?: string;
  } | null>(null);
  const [exact, setExact] = useState<{ key: string; count?: number; error?: string } | null>(null);
  const [counting, setCounting] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the body changes with the key.
  useEffect(() => {
    if (!key || !body) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<ExportEstimate>(url, { method: "POST", body, signal: controller.signal })
        .then((data) => setResult({ key, data }))
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === "AbortError") return;
          setResult({ key, error: toMessage(error) });
        });
    }, ESTIMATE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, url]);

  async function countExactly() {
    if (!key || !body) return;
    setCounting(true);
    try {
      const data = await api<ExportEstimate>(`${url}?exact=true`, { method: "POST", body });
      setResult({ key, data });
      setExact(typeof data.exact === "number" ? { key, count: data.exact } : null);
    } catch (error) {
      setExact({ key, error: toMessage(error) });
    } finally {
      setCounting(false);
    }
  }

  const current = result && result.key === key ? result : null;
  const currentExact = exact && exact.key === key ? exact : null;
  return {
    data: current?.data ?? null,
    exact: currentExact?.count ?? null,
    error: currentExact?.error ?? current?.error ?? null,
    loading: key !== null && current === null,
    counting,
    countExactly: () => void countExactly(),
  };
}

function EstimateLine({ estimate, enabled }: { estimate: EstimateState; enabled: boolean }) {
  if (!enabled) return null;
  const { data, exact } = estimate;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm" aria-live="polite">
      {estimate.loading ? (
        <span className="flex items-center gap-2 text-neutral-500">
          <Spinner className="size-4 text-neutral-400" /> Estimating…
        </span>
      ) : exact !== null ? (
        <span className="text-neutral-900" data-testid="export-estimate">
          {count(exact)}
        </span>
      ) : data ? (
        <span className="text-neutral-900" data-testid="export-estimate">
          {data.estimated === null ? "Feature count not known." : `About ${count(data.estimated)}`}
        </span>
      ) : null}
      {data && <span className="text-neutral-500">Limit {count(data.limit)}.</span>}
      {estimate.error && <span className="text-red-700">{estimate.error}</span>}
      {(data || estimate.error) && exact === null && (
        <Button
          className="px-2 py-1 text-xs"
          busy={estimate.counting}
          onClick={estimate.countExactly}
        >
          Count exactly
        </Button>
      )}
    </div>
  );
}
