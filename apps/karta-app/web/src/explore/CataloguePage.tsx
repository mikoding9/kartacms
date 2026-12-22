/**
 * /explore (D-122): the public maps and layers, with a search, a type switch,
 * keyword filters and a sort order, all kept in the URL so a search can be
 * shared. Results come in pages of PAGE_SIZE with "Load more".
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { Input } from "@base-ui/react/input";
import { Toggle as BaseToggle } from "@base-ui/react/toggle";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  LuArrowRight,
  LuLoaderCircle,
  LuSearch,
  LuSearchX,
  LuTriangleAlert,
  LuX,
} from "react-icons/lu";
import useSWRInfinite from "swr/infinite";
import { Link, useSearchParams } from "wouter";
import { Fieldset, IconButton, Select, ToggleGroup } from "../ui/controls.tsx";
import {
  type CataloguePage as CatalogueAnswer,
  type CatalogueItem,
  type CatalogueSort,
  type CatalogueType,
  catalogueUrl,
  type Filters,
  filtersToSearch,
  getJson,
  hasFilters,
  isCatalogueOff,
  MAX_QUERY_LENGTH,
  PAGE_SIZE,
  readFilters,
} from "./api.ts";
import { formatDate, geometryLabel, typeLabel } from "./format.ts";
import {
  Badge,
  BUTTON_PRIMARY,
  BUTTON_SECONDARY,
  CatalogueOff,
  cx,
  FOCUS_RING,
  PageShell,
  StateMessage,
  Thumbnail,
} from "./ui.tsx";

/** How long the search box waits after the last keystroke before searching. */
export const SEARCH_DEBOUNCE_MS = 300;

/** The keywords a card shows before "+N". */
const CARD_KEYWORDS = 3;

export function CataloguePage() {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => readFilters(params), [params]);

  const update = (next: Partial<Filters>, replace = false) =>
    setParams(filtersToSearch({ ...filters, ...next }), { replace });

  const { data, error, size, setSize, isLoading, isValidating, mutate } =
    useSWRInfinite<CatalogueAnswer>(
      (index, previous: CatalogueAnswer | null) => {
        if (previous && index * PAGE_SIZE >= previous.total) return null;
        return catalogueUrl(filters, index * PAGE_SIZE);
      },
      getJson,
      { revalidateFirstPage: false, revalidateOnFocus: false },
    );

  const first = data?.[0];
  // The title, intro and keyword filters stay in place while new filters load.
  const lastFirst = useRef<CatalogueAnswer | undefined>(undefined);
  if (first) lastFirst.current = first;
  const frame = first ?? lastFirst.current;
  useEffect(() => {
    if (frame) document.title = frame.title;
  }, [frame]);

  if (isCatalogueOff(error)) return <CatalogueOff />;

  const items = data?.flatMap((page) => page.items) ?? [];
  const total = first?.total ?? 0;
  const loadingMore = isValidating && data !== undefined && size > data.length;

  return (
    <PageShell>
      <Hero page={frame} />
      <div className="mx-auto max-w-7xl px-4 pb-16 sm:px-6 lg:px-8">
        <SearchBox query={filters.q} onSearch={(q) => update({ q }, true)} />
        <Toolbar
          filters={filters}
          total={first ? total : null}
          onType={(type) => update({ type })}
          onSort={(sort) => update({ sort })}
        />
        {frame && (
          <KeywordFilter
            keywords={frame.keywords}
            selected={filters.keyword}
            onSelect={(keyword) => update({ keyword })}
          />
        )}

        {error && !data ? (
          <StateMessage
            icon={<LuTriangleAlert aria-hidden className="size-6" />}
            title="The catalogue could not be loaded."
            action={
              <BaseButton type="button" className={BUTTON_SECONDARY} onClick={() => mutate()}>
                Try again
              </BaseButton>
            }
          >
            Check your connection and try again.
          </StateMessage>
        ) : isLoading || !first ? (
          <CardSkeletons />
        ) : items.length === 0 ? (
          <EmptyResults
            filters={filters}
            onClear={() =>
              setParams(filtersToSearch({ ...filters, q: "", type: null, keyword: null }))
            }
          />
        ) : (
          <section aria-labelledby="explore-results">
            <h2 id="explore-results" className="sr-only">
              Results
            </h2>
            <ul className="mt-6 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {items.map((item) => (
                <li key={`${item.type}:${item.slug}`} className="flex">
                  <Card item={item} onKeyword={(keyword) => update({ keyword })} />
                </li>
              ))}
            </ul>
            <div className="mt-10 flex flex-col items-center gap-3">
              <p className="text-sm text-neutral-500">
                Showing {items.length} of {total}
              </p>
              {error && (
                <p role="alert" className="text-sm text-red-700">
                  More results could not be loaded.
                </p>
              )}
              {items.length < total && (
                <BaseButton
                  type="button"
                  className={BUTTON_SECONDARY}
                  disabled={loadingMore}
                  aria-busy={loadingMore || undefined}
                  onClick={() => (error ? mutate() : setSize(size + 1))}
                >
                  {loadingMore && (
                    <LuLoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
                  )}
                  {loadingMore ? "Loading…" : error ? "Try again" : "Load more"}
                </BaseButton>
              )}
            </div>
          </section>
        )}
      </div>
    </PageShell>
  );
}

function Hero({ page }: { page: CatalogueAnswer | undefined }) {
  return (
    <div className="border-b border-neutral-200 bg-linear-to-b from-primary-50/70 to-white">
      <div className="mx-auto max-w-7xl px-4 pt-10 pb-8 sm:px-6 sm:pt-14 lg:px-8">
        {page ? (
          <>
            <h1 className="text-3xl font-semibold text-neutral-900 sm:text-4xl">{page.title}</h1>
            {page.intro && (
              <p className="mt-3 max-w-2xl text-base whitespace-pre-line text-neutral-600 sm:text-lg">
                {page.intro}
              </p>
            )}
          </>
        ) : (
          <div aria-hidden className="motion-safe:animate-pulse">
            <div className="h-9 w-48 rounded-md bg-neutral-200" />
            <div className="mt-4 h-5 w-full max-w-xl rounded-md bg-neutral-100" />
          </div>
        )}
      </div>
    </div>
  );
}

/** The search box: searches as you type (debounced) and on Enter. */
function SearchBox({ query, onSearch }: { query: string; onSearch: (q: string) => void }) {
  const id = useId();
  const [text, setText] = useState(query);
  const latest = useRef({ query, onSearch });
  latest.current = { query, onSearch };

  // The URL changed by other means (back button, "Clear filters"): follow it.
  useEffect(() => {
    setText((current) => (current.trim() === query ? current : query));
  }, [query]);

  useEffect(() => {
    const timer = setTimeout(() => {
      const q = text.trim();
      if (q !== latest.current.query) latest.current.onSearch(q);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const q = text.trim();
    if (q !== query) onSearch(q);
  };

  return (
    <search className="-mt-6 relative block">
      <form onSubmit={submit}>
        <label htmlFor={id} className="sr-only">
          Search maps and layers
        </label>
        <LuSearch
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-4 size-5 -translate-y-1/2 text-neutral-400"
        />
        <Input
          id={id}
          type="search"
          value={text}
          maxLength={MAX_QUERY_LENGTH}
          onChange={(event) => setText(event.target.value)}
          placeholder="Search by title, description or keyword"
          autoComplete="off"
          className="h-12 w-full rounded-lg border border-neutral-300 bg-white pr-12 pl-12 text-base text-neutral-900 shadow-sm placeholder:text-neutral-400 focus:border-primary-600 focus:ring-2 focus:ring-primary-600/20 focus:outline-none"
        />
        {text && (
          <IconButton
            label="Clear the search"
            onClick={() => {
              setText("");
              onSearch("");
            }}
            className="absolute top-1/2 right-3 size-7 -translate-y-1/2 text-neutral-500"
          >
            <LuX aria-hidden className="size-4" />
          </IconButton>
        )}
      </form>
    </search>
  );
}

/** The ToggleGroup value for "All": no type filter. */
const ALL = "all";

const TYPES: Array<{ value: CatalogueType | null; label: string }> = [
  { value: null, label: "All" },
  { value: "map", label: "Maps" },
  { value: "layer", label: "Layers" },
];

function Toolbar({
  filters,
  total,
  onType,
  onSort,
}: {
  filters: Filters;
  total: number | null;
  onType: (type: CatalogueType | null) => void;
  onSort: (sort: CatalogueSort) => void;
}) {
  const sortId = useId();
  return (
    <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-4">
        <ToggleGroup
          aria-label="Show"
          value={[filters.type ?? ALL]}
          onValueChange={(next) => {
            // Pressing the shown type again keeps it: one is always shown.
            const [type] = next;
            if (type !== undefined) onType(type === ALL ? null : (type as CatalogueType));
          }}
          className="inline-flex rounded-lg bg-neutral-100 p-1"
        >
          {TYPES.map((option) => (
            <BaseToggle
              key={option.label}
              value={option.value ?? ALL}
              className={cx(
                "rounded-md px-3.5 py-1.5 text-sm font-medium text-neutral-600 transition-colors hover:text-neutral-900",
                "data-pressed:bg-white data-pressed:text-neutral-900 data-pressed:shadow-sm",
                FOCUS_RING,
              )}
            >
              {option.label}
            </BaseToggle>
          ))}
        </ToggleGroup>
        {total !== null && (
          <p className="text-sm text-neutral-500" aria-live="polite">
            {total === 1 ? "1 result" : `${total} results`}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={sortId} className="text-sm text-neutral-600">
          Sort by
        </label>
        <Select<CatalogueSort>
          id={sortId}
          className="w-48"
          value={filters.sort}
          options={[
            { value: "updated", label: "Recently updated" },
            { value: "title", label: "Title (A to Z)" },
          ]}
          onValueChange={onSort}
        />
      </div>
    </div>
  );
}

function KeywordFilter({
  keywords,
  selected,
  onSelect,
}: {
  keywords: CatalogueAnswer["keywords"];
  selected: string | null;
  onSelect: (keyword: string | null) => void;
}) {
  const selectedKey = selected?.toLowerCase();
  const listed = keywords.some((item) => item.keyword.toLowerCase() === selectedKey);
  // A keyword from a link may be outside the top list: still show it, selected.
  const shown = selected && !listed ? [{ keyword: selected, count: null }, ...keywords] : keywords;
  if (shown.length === 0) return null;
  return (
    <Fieldset
      className="mt-5"
      legend="Keywords"
      legendClassName="mb-2 text-xs font-semibold tracking-wide text-neutral-500 uppercase"
    >
      <div className="flex flex-wrap gap-2">
        {shown.map((item) => {
          const active = item.keyword.toLowerCase() === selectedKey;
          return (
            <BaseToggle
              key={item.keyword}
              pressed={active}
              onPressedChange={() => onSelect(active ? null : item.keyword)}
              className={cx(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors",
                active
                  ? "border-primary-600 bg-primary-600 text-on-primary"
                  : "border-neutral-300 bg-white text-neutral-700 hover:border-neutral-400 hover:bg-neutral-50",
                FOCUS_RING,
              )}
            >
              {item.keyword}
              {item.count !== null && (
                <span className={active ? "text-primary-100" : "text-neutral-400"}>
                  {item.count}
                </span>
              )}
              {active && <LuX aria-hidden className="size-3.5" />}
            </BaseToggle>
          );
        })}
      </div>
    </Fieldset>
  );
}

function Card({ item, onKeyword }: { item: CatalogueItem; onKeyword: (keyword: string) => void }) {
  const geometry = item.layer ? geometryLabel(item.layer.geometryType) : null;
  const extra = item.keywords.length - CARD_KEYWORDS;
  const titleClass = cx(
    "rounded-sm after:absolute after:inset-0 after:content-[''] focus-visible:outline-none",
  );
  return (
    <article className="group relative flex w-full flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-xs transition hover:border-neutral-300 hover:shadow-md focus-within:ring-2 focus-within:ring-primary-600">
      <Thumbnail url={item.thumbnailUrl} type={item.type} className="aspect-[16/10]" />
      <div className="flex flex-1 flex-col p-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={item.type === "map" ? "blue" : "gray"}>{typeLabel(item)}</Badge>
          {geometry && <span className="text-xs text-neutral-500">{geometry}</span>}
        </div>
        <h3 className="mt-2 text-base leading-snug font-semibold text-neutral-900 group-hover:text-primary-700">
          {item.type === "map" ? (
            <a href={item.url} className={titleClass}>
              {item.title}
            </a>
          ) : (
            <Link href={item.url} className={titleClass}>
              {item.title}
            </Link>
          )}
        </h3>
        {item.description && (
          <p className="mt-1.5 line-clamp-3 text-sm text-neutral-600">{item.description}</p>
        )}
        {item.keywords.length > 0 && (
          <ul className="relative z-10 mt-3 flex flex-wrap gap-1.5" aria-label="Keywords">
            {item.keywords.slice(0, CARD_KEYWORDS).map((keyword) => (
              <li key={keyword}>
                <BaseButton
                  type="button"
                  onClick={() => onKeyword(keyword)}
                  title={`Show items with the keyword ${keyword}`}
                  className={cx(
                    "rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-700 hover:bg-primary-50 hover:text-primary-800",
                    FOCUS_RING,
                  )}
                >
                  {keyword}
                </BaseButton>
              </li>
            ))}
            {extra > 0 && <li className="px-1 py-0.5 text-xs text-neutral-500">+{extra}</li>}
          </ul>
        )}
        <div className="mt-auto flex items-center justify-between pt-4 text-xs text-neutral-500">
          <span>
            Updated <time dateTime={item.updatedAt}>{formatDate(item.updatedAt)}</time>
          </span>
          <LuArrowRight
            aria-hidden
            className="size-4 text-neutral-400 transition group-hover:translate-x-0.5 group-hover:text-primary-600"
          />
        </div>
      </div>
    </article>
  );
}

function CardSkeletons() {
  return (
    <div className="mt-6" aria-busy="true">
      <p role="status" className="sr-only">
        Loading…
      </p>
      <div
        aria-hidden
        className="grid motion-safe:animate-pulse grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
      >
        {Array.from({ length: 8 }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
          <div key={index} className="overflow-hidden rounded-lg border border-neutral-200">
            <div className="aspect-[16/10] bg-neutral-100" />
            <div className="space-y-2 p-4">
              <div className="h-4 w-16 rounded-full bg-neutral-100" />
              <div className="h-5 w-3/4 rounded-md bg-neutral-200" />
              <div className="h-4 w-full rounded-md bg-neutral-100" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EmptyResults({ filters, onClear }: { filters: Filters; onClear: () => void }) {
  if (!hasFilters(filters)) {
    return (
      <StateMessage
        icon={<LuSearch aria-hidden className="size-6" />}
        title="Nothing is listed yet."
      >
        Public maps and layers will appear here.
      </StateMessage>
    );
  }
  return (
    <StateMessage
      icon={<LuSearchX aria-hidden className="size-6" />}
      title={filters.q ? `Nothing matches “${filters.q}”.` : "Nothing matches these filters."}
      action={
        <BaseButton type="button" className={BUTTON_PRIMARY} onClick={onClear}>
          Clear filters
        </BaseButton>
      }
    >
      Try other words, or show all maps and layers.
    </StateMessage>
  );
}
