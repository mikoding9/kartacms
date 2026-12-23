/**
 * The Export dialog (D-097 to D-100): format, coordinate system, area, filters
 * and attributes, with a feature estimate against the limit. Exporting starts a
 * job; the file shows up in Files › Exports. An uploaded raster offers only its
 * Web Mercator COG, downloaded at once without a job (D-105).
 */
import { Dialog } from "@base-ui/react/dialog";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { LuDownload } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type {
  ExportEstimate,
  ExportFormat,
  ExportJson,
  ExportRequest,
  Layer,
} from "../api/types.ts";
import { FieldOption } from "../layers/FieldName.tsx";
import { FilterBar } from "../layers/FilterBar.tsx";
import { type Filters, NO_FILTERS } from "../layers/filters.ts";
import { SelectField } from "../layers/shared.tsx";
import { cogDownloadUrl, isUploadedRaster } from "../raster/raster.ts";
import {
  Alert,
  Button,
  Checkbox,
  Fieldset,
  Radio,
  RadioGroup,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { showToast } from "../ui/toast.tsx";
import {
  type BBox,
  crsOptions,
  type ExportDraft,
  estimateBody,
  exportAttributes,
  exportFilters,
  exportRequest,
  FORMATS,
  featureIdOf,
  fixedWgs84,
  isExportsKey,
  longShapefileNames,
  OTHER_CRS,
  WGS84,
} from "./formats.ts";

const BoxMap = lazy(() => import("./BoxMap.tsx").then((module) => ({ default: module.BoxMap })));

/** How long changes to the area or filters settle before the estimate is asked again. */
export const ESTIMATE_DELAY_MS = 400;

const MESSAGES: Record<string, string> = {
  too_many_exports:
    "You have 3 exports still running. Wait for one to finish, or cancel one in Files.",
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
                initialFilters={initialFilters ?? NO_FILTERS}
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
        <Fieldset legend="Format" legendClassName="mb-2 text-sm font-medium text-neutral-800">
          {/* One format for now; a group, so more can join it. */}
          <RadioGroup value="cog" onValueChange={() => {}}>
            <Radio
              variant="card"
              value="cog"
              label="Cloud-Optimized GeoTIFF (Web Mercator)"
              description="For QGIS and most GIS tools. Clipping and other systems come later."
            />
          </RadioGroup>
        </Fieldset>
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

  const filter = useMemo(() => exportFilters(layer, filters), [layer, filters]);

  const box = boxText.map((text) => (text.trim() === "" ? null : Number(text)));
  const draft: ExportDraft = {
    format,
    crs,
    otherCrs,
    area,
    box,
    filter,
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
      void mutate(isExportsKey);
      showToast(
        <>
          Export started. You'll find it in{" "}
          <Link href="/files/exports" className="font-medium underline">
            Files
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
        <Fieldset legend="Format" legendClassName="mb-2 text-sm font-medium text-neutral-800">
          <RadioGroup
            value={format}
            onValueChange={setFormat}
            className="grid gap-2 sm:grid-cols-2"
          >
            {FORMATS.map((item) => (
              <Radio
                key={item.value}
                variant="card"
                value={item.value}
                label={item.label}
                description={item.help}
              />
            ))}
          </RadioGroup>
        </Fieldset>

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
            <TextField
              label="EPSG code"
              className="max-w-sm"
              type="text"
              inputMode="numeric"
              placeholder="e.g. 25832"
              value={otherCrs}
              onChange={(event) => setOtherCrs(event.target.value)}
            />
          )}
          {longNames.length > 0 && (
            <Alert tone="warning">
              Shapefile cuts attribute names to 10 characters. These change:{" "}
              <span className="font-mono">{longNames.join(", ")}</span>.
            </Alert>
          )}
        </div>

        <Fieldset
          legend="Area"
          legendClassName="mb-2 text-sm font-medium text-neutral-800"
          className="space-y-2"
        >
          <RadioGroup value={area} onValueChange={setArea} className="flex gap-4">
            <Radio value="all" label="Whole layer" />
            <Radio value="box" label="A box" />
          </RadioGroup>
          {area === "box" && (
            <>
              <div className="grid grid-cols-4 gap-2">
                {(["West", "South", "East", "North"] as const).map((edge, index) => (
                  <TextField
                    key={edge}
                    label={edge}
                    type="text"
                    inputMode="decimal"
                    value={boxText[index] ?? ""}
                    onChange={(event) =>
                      setBoxText((current) =>
                        current.map((text, i) => (i === index ? event.target.value : text)),
                      )
                    }
                  />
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
        </Fieldset>

        <Fieldset legend="Filters" legendClassName="mb-2 text-sm font-medium text-neutral-800">
          {filters.chips.length === 0 && <p className="mb-2 text-sm text-neutral-500">All rows.</p>}
          <FilterBar
            layer={layer}
            attributes={exportAttributes(layer)}
            filters={filters}
            checked={filter}
            onChange={setFilters}
          />
        </Fieldset>

        <Fieldset legend="Attributes" legendClassName="mb-2 text-sm font-medium text-neutral-800">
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
                <Checkbox
                  key={name}
                  checked={isId || chosen.includes(name)}
                  disabled={isId}
                  onCheckedChange={(checked) =>
                    setChosen((current) =>
                      checked ? [...current, name] : current.filter((item) => item !== name),
                    )
                  }
                  label={
                    <>
                      <FieldOption layer={layer} name={name} />
                      {isId && (
                        <span className="ml-2 text-xs text-neutral-500">
                          feature id, always kept
                        </span>
                      )}
                    </>
                  }
                />
              );
            })}
          </div>
        </Fieldset>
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
  const key = body ? JSON.stringify({ area: body.area, filter: body.filter }) : null;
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
