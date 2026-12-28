/**
 * /explore (D-122): the public maps and layers, with a search, a type switch,
 * keyword filters and a sort order, all kept in the URL so a search can be
 * shared. Results come in pages of PAGE_SIZE with "Load more".
 *
 * D-150: the heading, search and keywords sit on the brand's painting; results
 * show as a grid or a list (kept per browser); the last search is remembered
 * for the layer page's breadcrumbs.
 */

import { Button as BaseButton } from "@base-ui/react/button";
import { Input } from "@base-ui/react/input";
import { Toggle as BaseToggle } from "@base-ui/react/toggle";
import {
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LuArrowRight,
  LuLayoutGrid,
  LuList,
  LuLoaderCircle,
  LuSearch,
  LuSearchX,
  LuTriangleAlert,
  LuX,
} from "react-icons/lu";
import useSWRInfinite from "swr/infinite";
import { Link, useSearchParams } from "wouter";
import { PARNASSUM_GROUND, Parnassum } from "../brand/Parnassum.tsx";
import { MarkdownText } from "../fields/MarkdownText.tsx";
import { markdownLine } from "../fields/markdown.ts";
import { Fieldset, IconButton, Select, ToggleGroup } from "../ui/controls.tsx";
import { RunningTitle } from "../ui/RunningTitle.tsx";
import { heroColour } from "./accent.ts";
import {
  type CataloguePage as CatalogueAnswer,
  type CatalogueItem,
  type CatalogueLook,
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
import { LookProvider, pageTitle, useLook } from "./look.ts";
import { type ResultsView, rememberSearch, useResultsView } from "./prefs.ts";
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

  const look = useLook();
  const first = data?.[0];
  // The title, intro and keyword filters stay in place while new filters load.
  const lastFirst = useRef<CatalogueAnswer | undefined>(undefined);
  if (first) lastFirst.current = first;
  const frame = first ?? lastFirst.current;
  useEffect(() => {
    if (frame) document.title = pageTitle(frame.title, look);
  }, [frame, look]);
  useEffect(() => rememberSearch(filtersToSearch(filters).toString()), [filters]);
  const [view, setView] = useResultsView();
  // What stands around the unfiltered list (D-200) is kept, for coming back to it.
  const searching = hasFilters(filters);
  const home = useRef<CatalogueAnswer | undefined>(undefined);
  if (first && !searching) home.current = first;
  const front = searching ? undefined : home.current;

  if (isCatalogueOff(error)) return <CatalogueOff />;

  const items = data?.flatMap((page) => page.items) ?? [];
  const total = first?.total ?? 0;
  const loadingMore = isValidating && data !== undefined && size > data.length;

  return (
    <PageShell>
      <Hero page={frame}>
        <SearchBox query={filters.q} onSearch={(q) => update({ q }, true)} />
        {frame && (
          <KeywordFilter
            keywords={frame.keywords}
            selected={filters.keyword}
            onSelect={(keyword) => update({ keyword })}
          />
        )}
      </Hero>
      <div className="mx-auto max-w-7xl px-4 pb-16 sm:px-6 lg:px-8">
        <Featured items={front?.featured} onKeyword={(keyword) => update({ keyword })} />
        <Toolbar
          filters={filters}
          total={first ? total : null}
          view={view}
          onType={(type) => update({ type })}
          onSort={(sort) => update({ sort })}
          onView={setView}
        />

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
          <CardSkeletons view={view} />
        ) : items.length === 0 ? (
          <EmptyResults
            filters={filters}
            keywords={frame?.keywords ?? []}
            onKeyword={(keyword) => update({ q: "", type: null, keyword })}
            onClear={() =>
              setParams(filtersToSearch({ ...filters, q: "", type: null, keyword: null }))
            }
          />
        ) : (
          <section aria-labelledby="explore-results">
            <h2 id="explore-results" className="sr-only">
              Results
            </h2>
            {view === "grid" ? (
              <CardGrid items={items} onKeyword={(keyword) => update({ keyword })} />
            ) : (
              <ul className="mt-6 divide-y divide-neutral-200 border-y border-neutral-200">
                {items.map((item) => (
                  <li key={`${item.type}:${item.slug}`}>
                    <Row item={item} onKeyword={(keyword) => update({ keyword })} />
                  </li>
                ))}
              </ul>
            )}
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
        <About text={front?.about} />
      </div>
    </PageShell>
  );
}

/** What the owner puts first (D-200). */
function Featured({
  items,
  onKeyword,
}: {
  items: CatalogueItem[] | undefined;
  onKeyword: (keyword: string) => void;
}) {
  if (!items?.length) return null;
  return (
    <section aria-labelledby="explore-featured" className="border-b border-neutral-200 pt-8 pb-10">
      <h2 id="explore-featured" className="text-xl font-semibold text-neutral-900">
        Featured
      </h2>
      <CardGrid items={items} onKeyword={onKeyword} />
    </section>
  );
}

/** What the owner says about the catalogue, in Markdown (D-200). */
function About({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  return (
    <section aria-labelledby="explore-about" className="mt-14 border-t border-neutral-200 pt-10">
      <h2 id="explore-about" className="text-xl font-semibold text-neutral-900">
        About
      </h2>
      <MarkdownText text={text} breaks className="mt-4 max-w-3xl text-base text-neutral-700" />
    </section>
  );
}

function CardGrid({
  items,
  onKeyword,
}: {
  items: CatalogueItem[];
  onKeyword: (keyword: string) => void;
}) {
  return (
    <ul className="mt-6 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {items.map((item) => (
        <li key={`${item.type}:${item.slug}`} className="flex">
          <Card item={item} onKeyword={onKeyword} />
        </li>
      ))}
    </ul>
  );
}

const nothing = () => {};

/** The page as it would look (D-199), for the settings: nothing in it does anything. */
export function CatalogueStill({ page }: { page: CatalogueAnswer }) {
  return (
    <LookProvider value={page.look}>
      <PageShell>
        <Hero page={page}>
          <SearchBox query="" onSearch={nothing} />
          <KeywordFilter keywords={page.keywords} selected={null} onSelect={nothing} />
        </Hero>
        <div className="mx-auto max-w-7xl px-4 pb-16 sm:px-6 lg:px-8">
          <Featured items={page.featured} onKeyword={nothing} />
          <Toolbar
            filters={readFilters(new URLSearchParams())}
            total={page.total}
            view="grid"
            onType={nothing}
            onSort={nothing}
            onView={nothing}
          />
          <CardGrid items={page.items} onKeyword={nothing} />
          <About text={page.about} />
        </div>
      </PageShell>
    </LookProvider>
  );
}

/** White, or a little softer over the painting, whose dark ground is known. */
const HERO_TEXT = {
  painting: { "--hero-soft": "rgb(255 255 255 / 0.8)", "--hero-mark": "#E8C98A" },
  other: { "--hero-soft": "#ffffff", "--hero-mark": "#ffffff" },
} as Record<string, CSSProperties>;

/** What is behind the heading (D-199): the painting, the owner's picture, or their colour. */
function HeroGround({ look }: { look: CatalogueLook }) {
  if (look.hero === "plain") return null;
  if (look.hero === "picture" && look.heroUrl) {
    return (
      <>
        <img
          src={look.heroUrl}
          alt=""
          data-testid="explore-picture"
          className="absolute inset-0 h-full w-full object-cover"
        />
        <div
          aria-hidden
          className="hero-shade absolute inset-0"
          style={{ "--shade": look.heroShade / 100 } as CSSProperties}
        />
      </>
    );
  }
  return (
    <>
      <Parnassum format="wide" testId="explore-art" />
      {/* Darker on the left, where the text sits. */}
      <div
        aria-hidden
        className="absolute inset-0 bg-linear-to-r from-black/60 via-black/25 to-transparent"
      />
    </>
  );
}

function Hero({ page, children }: { page: CatalogueAnswer | undefined; children: ReactNode }) {
  const look = useLook();
  const painting = look?.hero === "painting";
  return (
    <div
      className="relative isolate overflow-hidden"
      style={{
        background: !look || painting ? PARNASSUM_GROUND : heroColour(look.accent),
        ...HERO_TEXT[!look || painting ? "painting" : "other"],
      }}
    >
      {look && <HeroGround look={look} />}
      <div className="relative mx-auto max-w-7xl px-4 pt-12 pb-10 sm:px-6 sm:pt-16 sm:pb-12 lg:px-8">
        <div className="max-w-2xl">
          {page ? (
            <>
              <h1 className="font-heading text-3xl font-semibold text-white sm:text-5xl">
                {page.title}
              </h1>
              {page.intro && (
                <p className="mt-3 text-base whitespace-pre-line text-(--hero-soft) sm:text-lg">
                  {page.intro}
                </p>
              )}
              <Counts counts={page.counts} />
            </>
          ) : (
            <div aria-hidden className="motion-safe:animate-pulse">
              <div className="h-11 w-56 rounded-md bg-white/20" />
              <div className="mt-4 h-5 w-full max-w-xl rounded-md bg-white/10" />
            </div>
          )}
          <div className="mt-6">{children}</div>
        </div>
      </div>
    </div>
  );
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function Counts({ counts }: { counts: CatalogueAnswer["counts"] | undefined }) {
  if (!counts || counts.maps + counts.layers === 0) return null;
  const parts = [
    counts.maps > 0 && plural(counts.maps, "map", "maps"),
    counts.layers > 0 && plural(counts.layers, "layer", "layers"),
  ].filter(Boolean);
  return (
    <p className="mt-4 text-sm font-medium tracking-wide text-(--hero-mark)">{parts.join(" · ")}</p>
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
    <search className="relative block">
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
          className="h-13 w-full rounded-lg border border-transparent bg-surface pr-12 pl-12 text-base text-neutral-900 shadow-lg placeholder:text-neutral-400 focus:border-primary-600 focus:ring-4 focus:ring-primary-600/25 focus:outline-none"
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
  view,
  onType,
  onSort,
  onView,
}: {
  filters: Filters;
  total: number | null;
  view: ResultsView;
  onType: (type: CatalogueType | null) => void;
  onSort: (sort: CatalogueSort) => void;
  onView: (view: ResultsView) => void;
}) {
  const sortId = useId();
  return (
    <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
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
                "data-pressed:bg-surface data-pressed:text-neutral-900 data-pressed:shadow-sm",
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
        <label htmlFor={sortId} className="text-sm whitespace-nowrap text-neutral-600">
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
        <ToggleGroup
          aria-label="Layout"
          value={[view]}
          onValueChange={(next) => {
            const [chosen] = next;
            if (chosen === "grid" || chosen === "list") onView(chosen);
          }}
          className="inline-flex rounded-lg bg-neutral-100 p-1"
        >
          {VIEWS.map(({ value, label, Icon }) => (
            <BaseToggle
              key={value}
              value={value}
              aria-label={label}
              title={label}
              className={cx(
                "inline-flex size-8 items-center justify-center rounded-md text-neutral-500 transition-colors hover:text-neutral-900",
                "data-pressed:bg-surface data-pressed:text-neutral-900 data-pressed:shadow-sm",
                FOCUS_RING,
              )}
            >
              <Icon aria-hidden className="size-4" />
            </BaseToggle>
          ))}
        </ToggleGroup>
      </div>
    </div>
  );
}

const VIEWS = [
  { value: "grid", label: "Grid view", Icon: LuLayoutGrid },
  { value: "list", label: "List view", Icon: LuList },
] as const;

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
      legendClassName="mb-2 text-xs font-semibold tracking-wide text-(--hero-soft) uppercase"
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
                "inline-flex items-center gap-1.5 rounded-md border px-3 py-1 text-sm backdrop-blur-sm transition-colors",
                active
                  ? "border-(--hero-mark) bg-(--hero-mark) text-[#3b2a20]"
                  : "border-white/25 bg-black/25 text-white hover:border-white/50 hover:bg-black/40",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--hero-mark)",
              )}
            >
              {item.keyword}
              {item.count !== null && (
                <span className={active ? "text-[#3b2a20]/80" : "text-(--hero-soft)"}>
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
  return (
    <article className="group relative flex w-full flex-col overflow-hidden rounded-lg border border-neutral-200 bg-surface shadow-xs transition motion-safe:duration-200 hover:border-neutral-300 hover:shadow-lg motion-safe:hover:-translate-y-0.5 focus-within:ring-2 focus-within:ring-primary-600">
      <div className="relative">
        <Thumbnail url={item.thumbnailUrl} type={item.type} className="aspect-[16/10]" />
        <span className="absolute top-3 left-3">
          <TypeBadge item={item} />
        </span>
      </div>
      <div className="flex flex-1 flex-col p-4">
        <h3 className="text-base leading-snug font-semibold text-neutral-900 group-hover:text-primary-700">
          <ItemLink item={item} running />
        </h3>
        {geometry && <p className="mt-0.5 text-xs text-neutral-500">{geometry}</p>}
        {item.description && (
          <p className="mt-1.5 line-clamp-3 text-sm text-neutral-600">
            {markdownLine(item.description)}
          </p>
        )}
        <Keywords keywords={item.keywords} onKeyword={onKeyword} />
        <div className="mt-auto flex items-center justify-between pt-4 text-xs text-neutral-500">
          <Updated item={item} />
          <LuArrowRight
            aria-hidden
            className="size-4 text-neutral-400 transition group-hover:translate-x-0.5 group-hover:text-primary-600"
          />
        </div>
      </div>
    </article>
  );
}

/** One result in the list view: a small thumbnail, the facts, the whole description line. */
function Row({ item, onKeyword }: { item: CatalogueItem; onKeyword: (keyword: string) => void }) {
  const geometry = item.layer ? geometryLabel(item.layer.geometryType) : null;
  return (
    <article className="group relative flex gap-4 py-4 focus-within:ring-2 focus-within:ring-primary-600 sm:gap-5">
      <Thumbnail
        url={item.thumbnailUrl}
        type={item.type}
        className="aspect-[16/10] w-28 shrink-0 rounded-md sm:w-40"
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <TypeBadge item={item} />
          {geometry && <span className="text-xs text-neutral-500">{geometry}</span>}
          <span className="text-xs text-neutral-500">
            · <Updated item={item} />
          </span>
        </div>
        <h3 className="mt-1 text-base font-semibold text-neutral-900 group-hover:text-primary-700">
          <ItemLink item={item} />
        </h3>
        {item.description && (
          <p className="mt-1 line-clamp-2 text-sm text-neutral-600">
            {markdownLine(item.description)}
          </p>
        )}
        <Keywords keywords={item.keywords} onKeyword={onKeyword} />
      </div>
      <LuArrowRight
        aria-hidden
        className="mt-1 hidden size-4 shrink-0 self-center text-neutral-400 transition group-hover:translate-x-0.5 group-hover:text-primary-600 sm:block"
      />
    </article>
  );
}

function TypeBadge({ item }: { item: CatalogueItem }) {
  return <Badge tone={item.type === "map" ? "blue" : "gray"}>{typeLabel(item)}</Badge>;
}

function Updated({ item }: { item: CatalogueItem }) {
  return (
    <span>
      Updated <time dateTime={item.updatedAt}>{formatDate(item.updatedAt)}</time>
    </span>
  );
}

/**
 * The item's title as its link, stretched over the card or row. On one line: in a card a
 * long one runs while the card is pointed at, in the list it is whole in the tooltip.
 */
function ItemLink({ item, running = false }: { item: CatalogueItem; running?: boolean }) {
  const props = {
    href: item.url,
    title: running ? undefined : item.title,
    className:
      "block truncate rounded-sm focus-visible:outline-none after:absolute after:inset-0 after:content-['']",
  };
  const title = running ? <RunningTitle>{item.title}</RunningTitle> : item.title;
  // A map opens the viewer page, outside these routes: a full page load.
  return item.type === "map" ? <a {...props}>{title}</a> : <Link {...props}>{title}</Link>;
}

function Keywords({
  keywords,
  onKeyword,
}: {
  keywords: string[];
  onKeyword: (keyword: string) => void;
}) {
  if (keywords.length === 0) return null;
  const extra = keywords.length - CARD_KEYWORDS;
  return (
    <ul className="relative z-10 mt-3 flex flex-wrap gap-1.5" aria-label="Keywords">
      {keywords.slice(0, CARD_KEYWORDS).map((keyword) => (
        <li key={keyword}>
          <BaseButton
            type="button"
            onClick={() => onKeyword(keyword)}
            title={`Show items with the keyword ${keyword}`}
            className={cx(
              "rounded bg-neutral-100 px-2 py-0.5 text-xs text-neutral-700 hover:bg-primary-50 hover:text-primary-800",
              FOCUS_RING,
            )}
          >
            {keyword}
          </BaseButton>
        </li>
      ))}
      {extra > 0 && <li className="px-1 py-0.5 text-xs text-neutral-500">+{extra}</li>}
    </ul>
  );
}

function CardSkeletons({ view }: { view: ResultsView }) {
  return (
    <div className="mt-6" aria-busy="true">
      <p role="status" className="sr-only">
        Loading…
      </p>
      {view === "grid" ? (
        <div
          aria-hidden
          className="grid motion-safe:animate-pulse grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
        >
          {Array.from({ length: 8 }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
            <div key={index} className="overflow-hidden rounded-lg border border-neutral-200">
              <div className="aspect-[16/10] bg-neutral-100" />
              <div className="space-y-2 p-4">
                <div className="h-5 w-3/4 rounded-md bg-neutral-200" />
                <div className="h-4 w-full rounded-md bg-neutral-100" />
                <div className="h-4 w-1/2 rounded-md bg-neutral-100" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div aria-hidden className="divide-y divide-neutral-200 motion-safe:animate-pulse">
          {Array.from({ length: 6 }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
            <div key={index} className="flex gap-5 py-4">
              <div className="aspect-[16/10] w-28 shrink-0 rounded-md bg-neutral-100 sm:w-40" />
              <div className="flex-1 space-y-2 pt-1">
                <div className="h-4 w-20 rounded bg-neutral-100" />
                <div className="h-5 w-1/2 rounded-md bg-neutral-200" />
                <div className="h-4 w-3/4 rounded-md bg-neutral-100" />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyResults({
  filters,
  keywords,
  onKeyword,
  onClear,
}: {
  filters: Filters;
  keywords: CatalogueAnswer["keywords"];
  onKeyword: (keyword: string) => void;
  onClear: () => void;
}) {
  const suggestions = keywords
    .filter((item) => item.keyword.toLowerCase() !== filters.keyword?.toLowerCase())
    .slice(0, 5);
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
      <p>Try other words, or show all maps and layers.</p>
      {suggestions.length > 0 && (
        <div className="mt-5">
          <p className="text-xs font-semibold tracking-wide text-neutral-500 uppercase">
            Or try a keyword
          </p>
          <ul className="mt-2 flex flex-wrap justify-center gap-2">
            {suggestions.map((item) => (
              <li key={item.keyword}>
                <BaseButton
                  type="button"
                  onClick={() => onKeyword(item.keyword)}
                  className={cx(
                    "rounded border border-neutral-300 px-3 py-1 text-sm text-neutral-700 hover:border-primary-300 hover:bg-primary-50 hover:text-primary-800",
                    FOCUS_RING,
                  )}
                >
                  {item.keyword}
                </BaseButton>
              </li>
            ))}
          </ul>
        </div>
      )}
    </StateMessage>
  );
}
