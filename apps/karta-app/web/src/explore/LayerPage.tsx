/**
 * /explore/layers/:slug (D-122): one public layer with a preview map, its
 * metadata, the public maps that use it, and its links for developers with
 * steps to add it to QGIS.
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { Input } from "@base-ui/react/input";
import { lazy, type ReactNode, Suspense, useEffect } from "react";
import { LuArrowLeft, LuArrowRight, LuLayers, LuTriangleAlert } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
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

  const title = data?.layer.title;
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

function BackLink() {
  return (
    <Link
      href="/explore"
      className={cx(
        "inline-flex items-center gap-1.5 rounded-md text-sm font-medium text-neutral-600 hover:text-neutral-900",
        FOCUS_RING,
      )}
    >
      <LuArrowLeft aria-hidden className="size-4" />
      All maps and layers
    </Link>
  );
}

function LayerDetails({ page }: { page: CatalogueLayerPage }) {
  const { layer, links, maps } = page;
  const style = links.find((link) => link.rel === "style");
  const geometry = geometryLabel(layer.geometryType);

  return (
    <div className="mx-auto max-w-7xl px-4 pt-6 pb-16 sm:px-6 lg:px-8">
      <BackLink />
      <header className="mt-6">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>{kindLabel(layer.kind)}</Badge>
          {geometry && <span className="text-sm text-neutral-500">{geometry}</span>}
        </div>
        <h1 className="mt-2 text-2xl font-semibold text-neutral-900 sm:text-3xl">{layer.title}</h1>
        {layer.keywords.length > 0 && (
          <ul aria-label="Keywords" className="mt-3 flex flex-wrap gap-2">
            {layer.keywords.map((keyword) => (
              <li key={keyword}>
                <Link
                  href={`/explore?keyword=${encodeURIComponent(keyword)}`}
                  className={cx(
                    "inline-block rounded-full border border-neutral-300 px-3 py-0.5 text-sm text-neutral-700 hover:border-primary-300 hover:bg-primary-50 hover:text-primary-800",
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

      <div className="mt-8 grid grid-cols-1 gap-x-10 gap-y-10 lg:grid-cols-[minmax(0,1fr)_20rem] lg:grid-rows-[auto_1fr]">
        <div className="min-w-0 space-y-10 lg:col-start-1">
          {style ? (
            <Suspense
              fallback={
                <div className="h-72 motion-safe:animate-pulse rounded-lg bg-neutral-100 sm:h-96 lg:h-[28rem]" />
              }
            >
              <PreviewMap styleUrl={style.href} extent={layer.extent} title={layer.title} />
            </Suspense>
          ) : (
            <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-neutral-300 bg-neutral-50 text-sm text-neutral-500">
              No preview is available for this layer.
            </div>
          )}

          <Section title="About this layer">
            {layer.description ? (
              <p className="text-base whitespace-pre-line text-neutral-700">{layer.description}</p>
            ) : (
              <p className="text-sm text-neutral-500">No description yet.</p>
            )}
          </Section>
        </div>

        {/* On a phone the details follow the description; beside everything on a wide screen. */}
        <aside
          className="space-y-6 lg:sticky lg:top-6 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-start"
          aria-label="Layer details"
        >
          <DetailsCard layer={layer} />
          <MapsCard maps={maps} />
        </aside>

        <div className="min-w-0 space-y-10 lg:col-start-1">
          {layer.kind === "vector" && <Attributes attributes={layer.attributes} />}
          <Developers layer={layer} links={links} />
        </div>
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
    <section className="rounded-lg border border-neutral-200 bg-white p-5 shadow-xs">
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
        <div className="max-h-96 overflow-auto rounded-lg border border-neutral-200">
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
                  <td className="px-4 py-2 font-mono text-xs text-neutral-900 [overflow-wrap:anywhere]">
                    {attribute.name}
                  </td>
                  <td className="px-4 py-2 text-neutral-600">{attribute.type}</td>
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

function Developers({ layer, links }: { layer: CatalogueLayer; links: LayerLink[] }) {
  const steps = qgisSteps(layer, links);
  return (
    <Section title="For developers">
      {links.length === 0 ? (
        <p className="text-sm text-neutral-500">This layer has no public links.</p>
      ) : (
        <>
          <p className="text-sm text-neutral-600">
            Use these links to show the layer in your own maps and tools.
          </p>
          <ul className="mt-4 space-y-4">
            {links.map((link) => (
              <li key={`${link.rel}:${link.href}`}>
                <p className="mb-1.5 text-sm font-medium text-neutral-900">{link.title}</p>
                <UrlField label={link.title} value={link.href} />
              </li>
            ))}
          </ul>
        </>
      )}
      {steps && (
        <div className="mt-8 rounded-lg border border-neutral-200 bg-neutral-50 p-5">
          <h3 className="text-base font-semibold text-neutral-900">Add to QGIS</h3>
          <ol className="mt-3 list-decimal space-y-3 pl-5 text-sm text-neutral-700 marker:text-neutral-400">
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
        </div>
      )}
    </Section>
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
