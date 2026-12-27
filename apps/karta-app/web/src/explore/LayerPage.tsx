/**
 * /explore/layers/:slug (D-122): one public layer with a preview map, its
 * metadata, the public maps that use it, and its links for developers with
 * steps to add it to QGIS.
 *
 * D-150: breadcrumbs back to the last search, the preview wide at the top, and
 * "Use this layer" (links, QGIS, MapLibre) beside the description, staying in view.
 */

import { Button as BaseButton } from "@base-ui/react/button";
import { Input } from "@base-ui/react/input";
import { Tabs } from "@base-ui/react/tabs";
import type { Map as MapLibreMap } from "maplibre-gl";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useState } from "react";
import {
  LuArrowLeft,
  LuArrowRight,
  LuChevronRight,
  LuLayers,
  LuTriangleAlert,
} from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { MarkdownText } from "../fields/MarkdownText.tsx";
import { LegendView } from "../legend/Legend.tsx";
import type { Legend } from "../legend/types.ts";
import { useMapImages } from "../map/useMapImages.ts";
import {
  CatalogueError,
  type CatalogueLayer,
  type CatalogueLayerPage,
  getJson,
  isCatalogueOff,
  type LayerLink,
  layerUrl,
} from "./api.ts";
import { formatDate, geometryLabel, kindLabel, sourceLabel, zoomRange } from "./format.ts";
import { pageTitle, useLook } from "./look.ts";
import { lastSearchHref } from "./prefs.ts";
import { qgisSteps } from "./qgis.ts";
import {
  Badge,
  BUTTON_SECONDARY,
  CatalogueOff,
  CopyButton,
  cx,
  FOCUS_RING,
  PageShell,
  StateMessage,
} from "./ui.tsx";

// MapLibre loads only here, not with the catalogue's list.
const PreviewMap = lazy(() =>
  import("./PreviewMap.tsx").then((module) => ({ default: module.PreviewMap })),
);

export function LayerPage({ slug }: { slug: string }) {
  const { data, error, isLoading, mutate } = useSWR<CatalogueLayerPage>(layerUrl(slug), getJson, {
    revalidateOnFocus: false,
  });

  useEffect(() => {
    window.scrollTo?.({ top: 0 });
  }, []);

  const look = useLook();
  const title = data && pageTitle(data.layer.title, look);
  const notFound =
    error instanceof CatalogueError && error.status === 404 && !isCatalogueOff(error);
  useEffect(() => {
    if (title) document.title = title;
    else if (notFound) document.title = "Not available";
  }, [title, notFound]);

  if (isCatalogueOff(error)) return <CatalogueOff />;

  let content: ReactNode;
  if (data) {
    content = <LayerDetails page={data} />;
  } else if (notFound) {
    content = (
      <StateMessage
        headingLevel={1}
        icon={<LuLayers aria-hidden className="size-6" />}
        title="This layer is not available."
        action={
          <Link href="/explore" className={BUTTON_SECONDARY}>
            See all maps and layers
          </Link>
        }
      >
        The link may be wrong, or the layer is no longer public.
      </StateMessage>
    );
  } else if (error && !isLoading) {
    content = (
      <StateMessage
        headingLevel={1}
        icon={<LuTriangleAlert aria-hidden className="size-6" />}
        title="The layer could not be loaded."
        action={
          <BaseButton type="button" className={BUTTON_SECONDARY} onClick={() => mutate()}>
            Try again
          </BaseButton>
        }
      >
        Check your connection and try again.
      </StateMessage>
    );
  } else {
    content = <DetailSkeleton />;
  }

  return <PageShell>{content}</PageShell>;
}

/** Explore › the layer; "Explore" leads back to the last search in this tab. */
function Breadcrumbs({ title }: { title: string }) {
  return (
    <nav aria-label="Breadcrumb">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        <li>
          <Link
            href={lastSearchHref()}
            className={cx(
              "inline-flex items-center gap-1 rounded-md font-medium text-neutral-600 hover:text-neutral-900",
              FOCUS_RING,
            )}
          >
            <LuArrowLeft aria-hidden className="size-4" />
            All maps and layers
          </Link>
        </li>
        <li aria-hidden className="text-neutral-400">
          <LuChevronRight className="size-4" />
        </li>
        <li className="min-w-0 truncate text-neutral-500" aria-current="page">
          {title}
        </li>
      </ol>
    </nav>
  );
}

function LayerDetails({ page }: { page: CatalogueLayerPage }) {
  const { layer, links, maps } = page;
  const style = links.find((link) => link.rel === "style");
  const geometry = geometryLabel(layer.geometryType);
  const [drawn, setDrawn] = useState<{ legend: Legend | null; map: MapLibreMap | null }>({
    legend: null,
    map: null,
  });
  const getImage = useMapImages(drawn.map);
  const onLegend = useCallback(
    (legend: Legend | null, map: MapLibreMap | null) => setDrawn({ legend, map }),
    [],
  );

  return (
    <div className="mx-auto max-w-7xl px-4 pt-6 pb-16 sm:px-6 lg:px-8">
      <Breadcrumbs title={layer.title} />
      <header className="mt-6">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>{kindLabel(layer.kind)}</Badge>
          {geometry && <span className="text-sm text-neutral-500">{geometry}</span>}
        </div>
        <h1 className="mt-2 font-heading text-2xl font-semibold text-neutral-900 sm:text-4xl">
          {layer.title}
        </h1>
        {layer.keywords.length > 0 && (
          <ul aria-label="Keywords" className="mt-3 flex flex-wrap gap-2">
            {layer.keywords.map((keyword) => (
              <li key={keyword}>
                <Link
                  href={`/explore?keyword=${encodeURIComponent(keyword)}`}
                  className={cx(
                    "inline-block rounded border border-neutral-300 px-3 py-0.5 text-sm text-neutral-700 hover:border-primary-300 hover:bg-primary-50 hover:text-primary-800",
                    FOCUS_RING,
                  )}
                >
                  {keyword}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </header>

      {/* The preview first and wide: it is what people came to see. */}
      <div className="mt-6">
        {style ? (
          <Suspense
            fallback={
              <div className="h-80 motion-safe:animate-pulse rounded-lg bg-neutral-100 sm:h-[28rem] lg:h-[34rem]" />
            }
          >
            <PreviewMap
              styleUrl={style.href}
              extent={layer.extent}
              title={layer.title}
              className="h-80 sm:h-[28rem] lg:h-[34rem]"
              onLegend={onLegend}
            />
          </Suspense>
        ) : (
          <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-neutral-300 bg-neutral-50 text-sm text-neutral-500">
            No preview is available for this layer.
          </div>
        )}
      </div>

      <div className="mt-10 grid grid-cols-1 gap-x-10 gap-y-10 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-10">
          {drawn.legend && (
            <Card title="Legend">
              <LegendView legend={drawn.legend} getImage={getImage} limit={12} />
            </Card>
          )}
          <Section title="About this layer">
            {layer.description ? (
              <MarkdownText
                text={layer.description}
                breaks
                className="text-base text-neutral-700"
              />
            ) : (
              <p className="text-sm text-neutral-500">No description yet.</p>
            )}
          </Section>
          <section
            aria-label="Layer details"
            className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2"
          >
            <DetailsCard layer={layer} />
            <MapsCard maps={maps} />
          </section>
          {layer.kind === "vector" && <Attributes attributes={layer.attributes} />}
        </div>

        {/* Below the details on a phone; beside them, and staying in view, on a wide screen. */}
        <aside className="lg:sticky lg:top-22 lg:self-start" aria-label="Use this layer">
          <UsePanel layer={layer} links={links} />
        </aside>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="text-lg font-semibold text-neutral-900">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-neutral-200 bg-surface p-5 shadow-xs">
      <h2 className="text-sm font-semibold tracking-wide text-neutral-500 uppercase">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function DetailsCard({ layer }: { layer: CatalogueLayer }) {
  const rows: Array<[string, ReactNode]> = [
    [
      "Updated",
      <time key="updated" dateTime={layer.updatedAt}>
        {formatDate(layer.updatedAt)}
      </time>,
    ],
    ["Type", kindLabel(layer.kind)],
  ];
  const geometry = geometryLabel(layer.geometryType);
  if (geometry) rows.push(["Geometry", geometry]);
  rows.push(["Source", sourceLabel(layer.sourceType)]);
  rows.push(["Zoom levels", zoomRange(layer.minZoom, layer.maxZoom)]);
  if (layer.attribution) rows.push(["Attribution", layer.attribution]);
  if (layer.licence) rows.push(["Licence", layer.licence]);
  if (layer.contact) rows.push(["Contact", layer.contact]);

  return (
    <Card title="Details">
      <dl className="divide-y divide-neutral-100 text-sm">
        {rows.map(([term, value]) => (
          <div key={term} className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-2">
            <dt className="text-neutral-500">{term}</dt>
            <dd className="whitespace-pre-line text-neutral-900 [overflow-wrap:anywhere]">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function MapsCard({ maps }: { maps: CatalogueLayerPage["maps"] }) {
  return (
    <Card title="Maps using this layer">
      {maps.length === 0 ? (
        <p className="text-sm text-neutral-500">No public map uses this layer yet.</p>
      ) : (
        <ul className="-mx-2 space-y-0.5">
          {maps.map((map) => (
            <li key={map.slug}>
              <a
                href={map.url}
                className={cx(
                  "group flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-neutral-900 hover:bg-neutral-50 hover:text-primary-700",
                  FOCUS_RING,
                )}
              >
                <span className="min-w-0 truncate">{map.title}</span>
                <LuArrowRight
                  aria-hidden
                  className="size-4 shrink-0 text-neutral-400 group-hover:text-primary-600"
                />
              </a>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Attributes({ attributes }: { attributes: CatalogueLayer["attributes"] }) {
  return (
    <Section title="Attributes">
      {attributes.length === 0 ? (
        <p className="text-sm text-neutral-500">This layer has no attributes.</p>
      ) : (
        <div className="relative max-h-96 overflow-auto rounded-lg border border-neutral-200">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-neutral-50 text-xs text-neutral-500 uppercase">
              <tr>
                <th scope="col" className="px-4 py-2 font-semibold">
                  Name
                </th>
                <th scope="col" className="px-4 py-2 font-semibold">
                  Type
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {attributes.map((attribute) => (
                <tr key={attribute.name}>
                  {/* The column name stays: filters and the APIs use it (D-158). */}
                  <td className="px-4 py-2 text-neutral-900 [overflow-wrap:anywhere]">
                    {attribute.label && <p className="font-medium">{attribute.label}</p>}
                    <p className={cx("font-mono text-xs", attribute.label && "text-neutral-500")}>
                      {attribute.name}
                    </p>
                    {attribute.description && (
                      <p className="mt-1 whitespace-pre-line text-neutral-600">
                        {attribute.description}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-2 align-top text-neutral-600">{attribute.type}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function UrlField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2">
      <Input
        readOnly
        value={value}
        aria-label={label}
        onFocus={(event) => event.target.select()}
        className="h-9 min-w-0 flex-1 rounded-md border border-neutral-200 bg-neutral-50 px-3 font-mono text-xs text-neutral-800 focus:border-primary-600 focus:ring-2 focus:ring-primary-600/20 focus:outline-none"
      />
      <CopyButton text={value} label={label} />
    </div>
  );
}

const TAB = cx(
  "relative z-10 flex-1 rounded-md px-2 py-1.5 text-sm font-medium text-neutral-600 transition-colors hover:text-neutral-900 data-active:text-neutral-900",
  FOCUS_RING,
);

/** "Use this layer": its links, the steps for QGIS, and a MapLibre snippet, each to copy. */
function UsePanel({ layer, links }: { layer: CatalogueLayer; links: LayerLink[] }) {
  const steps = qgisSteps(layer, links);
  const style = links.find((link) => link.rel === "style");
  return (
    <Card title="Use this layer">
      {links.length === 0 ? (
        <p className="text-sm text-neutral-500">This layer has no public links.</p>
      ) : (
        <Tabs.Root defaultValue="links">
          <Tabs.List className="relative flex rounded-lg bg-neutral-100 p-1">
            <Tabs.Tab value="links" className={TAB}>
              Links
            </Tabs.Tab>
            {steps && (
              <Tabs.Tab value="qgis" className={TAB}>
                QGIS
              </Tabs.Tab>
            )}
            {style && (
              <Tabs.Tab value="maplibre" className={TAB}>
                MapLibre
              </Tabs.Tab>
            )}
            <Tabs.Indicator className="absolute top-1 left-0 h-[calc(100%-0.5rem)] w-(--active-tab-width) translate-x-(--active-tab-left) rounded-md bg-surface shadow-sm transition-all duration-200" />
          </Tabs.List>
          <Tabs.Panel value="links" className="mt-4 outline-none">
            <ul className="space-y-3">
              {links.map((link) => (
                <li key={`${link.rel}:${link.href}`}>
                  <p className="mb-1 text-xs font-medium text-neutral-700">{link.title}</p>
                  <UrlField label={link.title} value={link.href} />
                </li>
              ))}
            </ul>
          </Tabs.Panel>
          {steps && (
            <Tabs.Panel value="qgis" className="mt-4 outline-none">
              <h3 className="sr-only">Add to QGIS</h3>
              <ol className="list-decimal space-y-3 pl-5 text-sm text-neutral-700 marker:text-neutral-400">
                {steps.map((step) => (
                  <li key={step.text}>
                    {step.text}
                    {step.copy && (
                      <div className="mt-2">
                        <UrlField label={step.copy.label} value={step.copy.value} />
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            </Tabs.Panel>
          )}
          {style && (
            <Tabs.Panel value="maplibre" className="mt-4 outline-none">
              <MapLibreSnippet styleUrl={style.href} extent={layer.extent} />
            </Tabs.Panel>
          )}
        </Tabs.Root>
      )}
    </Card>
  );
}

/** The few lines that show the layer in a MapLibre GL JS page. */
export function mapLibreSnippet(styleUrl: string, extent: CatalogueLayer["extent"]): string {
  const view = extent
    ? `  bounds: [${extent.map((value) => Number(value.toFixed(5))).join(", ")}],`
    : "  center: [0, 0],\n  zoom: 1,";
  return [
    `const map = new maplibregl.Map({`,
    `  container: "map",`,
    `  style: "${styleUrl}",`,
    view,
    `});`,
  ].join("\n");
}

function MapLibreSnippet({
  styleUrl,
  extent,
}: {
  styleUrl: string;
  extent: CatalogueLayer["extent"];
}) {
  const code = mapLibreSnippet(styleUrl, extent);
  return (
    <div>
      <p className="text-sm text-neutral-600">
        In a page that loads{" "}
        <a href="https://maplibre.org/maplibre-gl-js/docs/" className="link-inline">
          MapLibre GL JS
        </a>{" "}
        and has an element with the id <code className="font-mono text-xs">map</code>:
      </p>
      <pre className="mt-3 overflow-x-auto rounded-md border border-neutral-200 bg-neutral-50 p-3 font-mono text-xs leading-relaxed text-neutral-800">
        <code>{code}</code>
      </pre>
      <div className="mt-2 flex justify-end">
        <CopyButton text={code} label="MapLibre code" />
      </div>
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="mx-auto max-w-7xl px-4 pt-6 pb-16 sm:px-6 lg:px-8" aria-busy="true">
      <p role="status" className="sr-only">
        Loading…
      </p>
      <div aria-hidden className="motion-safe:animate-pulse">
        <div className="h-4 w-40 rounded-md bg-neutral-100" />
        <div className="mt-8 h-8 w-72 max-w-full rounded-md bg-neutral-200" />
        <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="h-72 rounded-lg bg-neutral-100 sm:h-96" />
          <div className="h-64 rounded-lg bg-neutral-100" />
        </div>
      </div>
    </div>
  );
}
