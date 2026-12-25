/** What the catalogue features and links to (D-200): two fields of its settings form. */
import { Combobox } from "@base-ui/react/combobox";
import { useId, useRef, useState } from "react";
import { LuArrowDown, LuArrowUp, LuPlus, LuTrash2 } from "react-icons/lu";
import useSWR from "swr";
import type { CatalogueListedItem, CatalogueSetting } from "../api/types.ts";
import { Button, CONTROL, IconButton, Input } from "../ui/index.tsx";
import { useDebounced } from "../ui/useDebounced.ts";

export const MAX_FEATURED = 4;
export const MAX_LINKS = { header: 3, footer: 8 } as const;
const MAX_LABEL = 40;
const MAX_ADDRESS = 1000;

type FeaturedRef = CatalogueSetting["featured"][number];

/** A new array with the item at `from` moved to `to`. */
export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * Up to four public maps and layers, in order. `known` has those whose title we know;
 * one that isn't there is not public (any more), and can only be taken out.
 */
export function FeaturedField({
  value,
  known,
  onChange,
}: {
  value: FeaturedRef[];
  known: ReadonlyMap<string, CatalogueListedItem>;
  /** `added` is the item just chosen. */
  onChange: (value: FeaturedRef[], added?: CatalogueListedItem) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const q = useDebounced(text.trim(), 250);
  const { data } = useSWR<{ items: CatalogueListedItem[] }>(
    `/api/settings/catalogue/items${q ? `?${new URLSearchParams({ q })}` : ""}`,
    { keepPreviousData: true },
  );
  const items = (data?.items ?? []).filter((item) => !value.some((ref) => ref.id === item.id));
  const full = value.length >= MAX_FEATURED;
  return (
    <div className="space-y-3">
      {value.length > 0 && (
        <ol
          aria-label="Featured"
          className="divide-y divide-neutral-200 rounded-md border border-neutral-200"
        >
          {value.map((ref, at) => {
            const item = known.get(ref.id);
            const title = item?.title ?? `A ${ref.type} that isn't public`;
            return (
              <li key={ref.id} className="flex items-center gap-1 py-1.5 pr-1.5 pl-3">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-neutral-900">{title}</span>
                  <span className="block text-xs text-neutral-500">
                    {item ? (ref.type === "map" ? "Map" : "Layer") : "Visitors don't see it."}
                  </span>
                </span>
                <IconButton
                  label={`Move ${title} up`}
                  disabled={at === 0}
                  onClick={() => onChange(moved(value, at, at - 1))}
                >
                  <LuArrowUp className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  label={`Move ${title} down`}
                  disabled={at === value.length - 1}
                  onClick={() => onChange(moved(value, at, at + 1))}
                >
                  <LuArrowDown className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  label={`Remove ${title}`}
                  onClick={() => onChange(value.filter((other) => other !== ref))}
                >
                  <LuTrash2 className="size-4" aria-hidden />
                </IconButton>
              </li>
            );
          })}
        </ol>
      )}
      {full ? (
        <p className="text-xs text-neutral-500">
          {MAX_FEATURED} is the most. Remove one to choose another.
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          <label htmlFor={id} className="text-sm font-medium text-neutral-800">
            Add a public map or layer
          </label>
          <Combobox.Root
            items={items}
            // The server searches.
            filter={null}
            value={null}
            inputValue={text}
            onInputValueChange={(next) => setText(next)}
            itemToStringLabel={(item: CatalogueListedItem) => item.title}
            onValueChange={(item: CatalogueListedItem | null) => {
              if (!item) return;
              onChange([...value, { type: item.type, id: item.id }], item);
              setText("");
            }}
          >
            <Combobox.Input id={id} placeholder="Search" className={CONTROL} />
            <Combobox.Portal>
              <Combobox.Positioner className="z-50 outline-none" sideOffset={4}>
                <Combobox.Popup className="w-(--anchor-width) rounded-md border border-neutral-200 bg-surface py-1 text-sm text-neutral-900 shadow-lg outline-none">
                  <Combobox.Empty className="px-3 py-2 text-neutral-500 empty:hidden">
                    {data ? "Nothing public matches." : "Searching…"}
                  </Combobox.Empty>
                  <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-y-auto data-empty:p-0">
                    {(item: CatalogueListedItem) => (
                      <Combobox.Item
                        key={item.id}
                        value={item}
                        className="flex cursor-default items-center justify-between gap-3 px-3 py-1.5 outline-none select-none data-highlighted:bg-neutral-100"
                      >
                        <span className="truncate">{item.title}</span>
                        <span className="shrink-0 text-xs text-neutral-500">
                          {item.type === "map" ? "Map" : "Layer"}
                        </span>
                      </Combobox.Item>
                    )}
                  </Combobox.List>
                </Combobox.Popup>
              </Combobox.Positioner>
            </Combobox.Portal>
          </Combobox.Root>
        </div>
      )}
    </div>
  );
}

/** A link as typed; `key` tells rows apart. */
export interface LinkDraft {
  key: number;
  label: string;
  url: string;
}

const isBlank = ({ label, url }: LinkDraft) => !label.trim() && !url.trim();

/** What is saved: empty rows are not. */
export const linksOf = (drafts: LinkDraft[]) =>
  drafts
    .filter((draft) => !isBlank(draft))
    .map(({ label, url }) => ({ label: label.trim(), url: url.trim() }));

/** The server's rule: a web or mail address in full. */
const isAddress = (url: string) =>
  /^(?:https?:\/\/|mailto:)[^\s]+$/i.test(url) && URL.canParse(url);

export function linkProblem(draft: LinkDraft): string | undefined {
  if (isBlank(draft)) return undefined;
  if (!isAddress(draft.url.trim())) {
    return "Use a full address that starts with https://, http:// or mailto:.";
  }
  return draft.label.trim() ? undefined : "Give the link a text.";
}

/** Links with a text and an address, in a fixed order. */
export function LinksField({
  label,
  max,
  value,
  onChange,
}: {
  label: string;
  max: number;
  value: LinkDraft[];
  onChange: (value: LinkDraft[]) => void;
}) {
  const id = useId();
  // No complaint about a row while it is typed for the first time.
  const [left, setLeft] = useState<ReadonlySet<number>>(new Set());
  const next = useRef(Math.max(0, ...value.map(({ key }) => key)) + 1);
  const change = (key: number, update: Partial<LinkDraft>) =>
    onChange(value.map((draft) => (draft.key === key ? { ...draft, ...update } : draft)));
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-neutral-800">{label}</legend>
      {value.map((draft, at) => {
        const problem = left.has(draft.key) ? linkProblem(draft) : undefined;
        const name = `${label}, link ${at + 1}`;
        return (
          <fieldset
            key={draft.key}
            aria-label={name}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setLeft((keys) => new Set(keys).add(draft.key));
              }
            }}
          >
            <div className="flex items-center gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-[2fr_3fr] gap-2">
                <Input
                  aria-label={`${name}: text`}
                  placeholder="Text"
                  maxLength={MAX_LABEL}
                  value={draft.label}
                  onChange={(event) => change(draft.key, { label: event.target.value })}
                />
                <Input
                  aria-label={`${name}: address`}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? `${id}-${draft.key}` : undefined}
                  placeholder="https://"
                  maxLength={MAX_ADDRESS}
                  spellCheck={false}
                  value={draft.url}
                  onChange={(event) => change(draft.key, { url: event.target.value })}
                />
              </div>
              <IconButton
                label={`Remove ${name}`}
                onClick={() => onChange(value.filter((other) => other !== draft))}
              >
                <LuTrash2 className="size-4" aria-hidden />
              </IconButton>
            </div>
            {problem && (
              <p id={`${id}-${draft.key}`} className="mt-1 text-xs text-red-600">
                {problem}
              </p>
            )}
          </fieldset>
        );
      })}
      {value.length < max ? (
        <Button
          aria-label={`Add a link: ${label}`}
          onClick={() => onChange([...value, { key: next.current++, label: "", url: "" }])}
        >
          <LuPlus className="size-4" aria-hidden />
          Add a link
        </Button>
      ) : (
        <p className="text-xs text-neutral-500">{max} is the most.</p>
      )}
    </fieldset>
  );
}
