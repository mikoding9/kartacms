/**
 * What the command palette offers without asking the server (D-145): the pages
 * of the sidebar and a few actions, a small fuzzy match for them, and the
 * last few places opened from the palette, remembered in this browser.
 */
import type { Ability } from "../api/types.ts";

export type PaletteGroup =
  "Recent" | "Pages" | "Actions" | "Layers" | "Maps" | "Users" | "Teams" | "Jobs";

/** One row of the palette: a place to go (`href`) or something to do (`run`). */
export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  /** A second, quieter line: a slug, an email, a status. */
  hint?: string | undefined;
  /** More words the fuzzy match looks at. */
  keywords?: string | undefined;
  href?: string | undefined;
  run?: (() => void) | undefined;
  /** Offered only to people with this ability (D-165). */
  needs?: Ability | undefined;
}

/** Every screen of the sidebar, with its sub-pages (D-141, D-145). */
export const PAGES: PaletteItem[] = [
  { id: "page:/", group: "Pages", label: "Dashboard", href: "/", keywords: "home overview" },
  { id: "page:/maps", group: "Pages", label: "Maps", href: "/maps" },
  { id: "page:/layers", group: "Pages", label: "Layers", href: "/layers", keywords: "data" },
  {
    id: "page:/files/uploads",
    group: "Pages",
    label: "Files › Uploads",
    href: "/files/uploads",
    needs: "manage_layers",
  },
  {
    id: "page:/files/exports",
    group: "Pages",
    label: "Files › Exports",
    href: "/files/exports",
    keywords: "downloads",
  },
  { id: "page:/jobs", group: "Pages", label: "Jobs", href: "/jobs", needs: "manage_layers" },
  {
    id: "page:/assets/basemaps",
    group: "Pages",
    label: "Assets › Basemaps",
    href: "/assets/basemaps",
    needs: "administer",
  },
  {
    id: "page:/assets/icons",
    group: "Pages",
    label: "Assets › Icons",
    href: "/assets/icons",
    keywords: "sprites",
    needs: "administer",
  },
  {
    id: "page:/assets/fonts",
    group: "Pages",
    label: "Assets › Fonts",
    href: "/assets/fonts",
    keywords: "glyphs",
    needs: "administer",
  },
  {
    id: "page:/access/users",
    group: "Pages",
    label: "People › Users",
    href: "/access/users",
    keywords: "accounts",
    needs: "administer",
  },
  {
    id: "page:/access/teams",
    group: "Pages",
    label: "People › Teams",
    href: "/access/teams",
    keywords: "groups permissions roles",
    needs: "administer",
  },
  {
    id: "page:/access/audit",
    group: "Pages",
    label: "Audit log",
    href: "/access/audit",
    keywords: "history activity",
    needs: "administer",
  },
  {
    id: "page:/access/api-keys",
    group: "Pages",
    label: "API keys",
    href: "/access/api-keys",
    keywords: "tokens",
  },
  {
    id: "page:/settings/catalogue",
    group: "Pages",
    label: "Settings › Catalogue",
    href: "/settings/catalogue",
    needs: "administer",
  },
  {
    id: "page:/settings/webhooks",
    group: "Pages",
    label: "Integrations › Webhooks",
    href: "/settings/webhooks",
    keywords: "settings events notify",
    needs: "administer",
  },
  {
    id: "page:/settings/tools",
    group: "Pages",
    label: "Integrations › Tools",
    href: "/settings/tools",
    keywords: "settings recipes steps",
    needs: "administer",
  },
  {
    id: "page:/account",
    group: "Pages",
    label: "Settings › Account",
    href: "/account",
    keywords: "password profile theme",
  },
  {
    id: "page:/docs/api",
    group: "Pages",
    label: "API reference",
    href: "/docs/api",
    keywords: "openapi docs",
  },
];

/**
 * A subsequence match: every character of the query appears in order. Higher is
 * better: a match at the start of a word, and characters next to each other,
 * count more. `null` when it does not match.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct !== -1) {
    const atWord = direct === 0 || /[\s›/._-]/.test(t[direct - 1] ?? "");
    return 1000 - direct + (atWord ? 500 : 0);
  }
  let score = 0;
  let from = 0;
  let previous = -2;
  for (const char of q) {
    if (char === " ") continue;
    const at = t.indexOf(char, from);
    if (at === -1) return null;
    if (at === previous + 1) score += 5;
    if (at === 0 || /[\s›/._-]/.test(t[at - 1] ?? "")) score += 10;
    score -= at - from;
    previous = at;
    from = at + 1;
  }
  return score;
}

/** The items that match `query`, best first; all of them, in order, for an empty query. */
export function rankItems(items: PaletteItem[], query: string): PaletteItem[] {
  if (!query.trim()) return items;
  return items
    .map((item) => {
      const label = fuzzyScore(query, item.label);
      const extra = item.keywords ? fuzzyScore(query, item.keywords) : null;
      const best = Math.max(label ?? -Infinity, extra === null ? -Infinity : extra - 200);
      return { item, score: best };
    })
    .filter(({ score }) => score !== -Infinity)
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item);
}

// ---------------------------------------------------------------------------
// Recent places

const RECENT_KEY = "karta.palette.recent";
const RECENT_MAX = 5;

type StoredRecent = Pick<PaletteItem, "id" | "label" | "hint" | "href">;

export function readRecent(): PaletteItem[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is StoredRecent =>
          typeof entry?.id === "string" &&
          typeof entry?.label === "string" &&
          typeof entry?.href === "string",
      )
      .slice(0, RECENT_MAX)
      .map((entry) => ({
        id: `recent:${entry.id}`,
        group: "Recent" as const,
        label: entry.label,
        hint: entry.hint,
        href: entry.href,
      }));
  } catch {
    return [];
  }
}

/** Remembers a place opened from the palette, newest first. */
export function rememberRecent(item: PaletteItem): void {
  if (!item.href) return;
  const id = item.id.replace(/^recent:/, "");
  const entry: StoredRecent = { id, label: item.label, hint: item.hint, href: item.href };
  const rest = readRecent()
    .map((recent) => ({ ...recent, id: recent.id.replace(/^recent:/, "") }))
    .filter((recent) => recent.id !== id);
  try {
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify(
        [entry, ...rest].slice(0, RECENT_MAX).map(({ id, label, hint, href }) => ({
          id,
          label,
          hint,
          href,
        })),
      ),
    );
  } catch {
    // Storage full or blocked: the palette works without recents.
  }
}
