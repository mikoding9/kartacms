/**
 * What the explore pages remember in this browser (D-150): the results layout
 * (grid or list, kept across visits) and the last search, for this tab only, so
 * the layer page's breadcrumbs lead back to the same results.
 */
import { useState } from "react";

export type ResultsView = "grid" | "list";

const VIEW_KEY = "karta.explore.view";
const SEARCH_KEY = "karta.explore.search";

function read(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}

function write(storage: () => Storage, key: string, value: string): void {
  try {
    storage().setItem(key, value);
  } catch {
    // Storage off or full: the page works without it.
  }
}

/** Grid or list, read once and saved on change. */
export function useResultsView(): [ResultsView, (view: ResultsView) => void] {
  const [view, setView] = useState<ResultsView>(() =>
    read(() => localStorage, VIEW_KEY) === "list" ? "list" : "grid",
  );
  return [
    view,
    (next) => {
      setView(next);
      write(() => localStorage, VIEW_KEY, next);
    },
  ];
}

/** Keeps the catalogue's query string (without "?"), for `lastSearchHref`. */
export function rememberSearch(search: string): void {
  write(() => sessionStorage, SEARCH_KEY, search);
}

/** /explore with the last search in this tab, or plain /explore. */
export function lastSearchHref(): string {
  const search = read(() => sessionStorage, SEARCH_KEY);
  return search ? `/explore?${search}` : "/explore";
}
