/**
 * Instance settings an admin changes in the panel (D-122), one row per key in
 * `karta.instance_settings`. Here, only `catalogue`: whether it is on, its title and
 * intro, its owner's look (D-199), and what they say and feature (D-200).
 *
 * The setting is read on every catalogue request, viewer page and root file,
 * so it is kept in memory. A change through this replica clears it at once;
 * other replicas see it within the TTL (10 s by default).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { catalogueImageUrl, IMAGE_NAME } from "./images.js";

export const CATALOGUE_KEY = "catalogue";
export const MAX_CATALOGUE_TITLE = 100;
export const MAX_CATALOGUE_INTRO = 1000;

export const MAX_CATALOGUE_NAME = 60;
export const HEROES = ["painting", "picture", "plain"] as const;
export type Hero = (typeof HEROES)[number];
/** Percent of black over the hero's picture. White text on a white picture needs 54. */
export const HERO_SHADE = { min: 55, max: 90, default: 60 } as const;
export const ACCENT = /^#[0-9a-f]{6}$/;

export const MAX_ABOUT = 20_000;
export const MAX_FEATURED = 4;
export const MAX_LINKS = { header: 3, footer: 8 } as const;
export const MAX_LINK_LABEL = 40;
export const MAX_LINK_URL = 1000;

/** By id: a map's slug can change. */
export interface FeaturedRef {
  type: "map" | "layer";
  id: string;
}

export interface CatalogueLink {
  label: string;
  url: string;
}

/** A web or mail address in full: anyone can click it, so nothing else (`javascript:`) will do. */
export function isLinkAddress(url: string): boolean {
  if (!/^(?:https?:\/\/|mailto:)[^\s]+$/i.test(url)) return false;
  return URL.canParse(url);
}

export interface CatalogueSetting {
  enabled: boolean;
  /** Everything public is listed, also what no admin listed (D-208). */
  listAll: boolean;
  title: string | null;
  intro: string | null;
  /** Whose catalogue it is; null: Karta's logo stands in the header. */
  name: string | null;
  /** Names of stored pictures (images.ts). `logoDark` is for the dark theme; null: `logo`. */
  logo: string | null;
  logoDark: string | null;
  hero: Hero;
  heroImage: string | null;
  heroShade: number;
  /** `#rrggbb`; the page works out its shades. */
  accent: string | null;
  /** Markdown, under the list. */
  about: string | null;
  /** In order. Only those that are public are shown. */
  featured: FeaturedRef[];
  headerLinks: CatalogueLink[];
  footerLinks: CatalogueLink[];
  /** Whether the header has "Sign in"; `/login` works either way. */
  signIn: boolean;
}

/** A missing row: the catalogue is off (D-122). */
export const CATALOGUE_DEFAULT: CatalogueSetting = {
  enabled: false,
  listAll: false,
  title: null,
  intro: null,
  name: null,
  logo: null,
  logoDark: null,
  hero: "painting",
  heroImage: null,
  heroShade: HERO_SHADE.default,
  accent: null,
  about: null,
  featured: [],
  headerLinks: [],
  footerLinks: [],
  signIn: true,
};

export type CatalogueChanges = { [K in keyof CatalogueSetting]?: CatalogueSetting[K] | undefined };

/** What the public pages draw (D-199): the look, with addresses instead of names. */
export interface CatalogueLook {
  name: string | null;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  hero: Hero;
  heroUrl: string | null;
  heroShade: number;
  accent: string | null;
  headerLinks: CatalogueLink[];
  footerLinks: CatalogueLink[];
  signIn: boolean;
}

export function catalogueLook(setting: CatalogueSetting): CatalogueLook {
  const { name, logo, logoDark, heroImage, heroShade, accent } = setting;
  const { headerLinks, footerLinks, signIn } = setting;
  // A picture that was never sent, or was taken away: the painting.
  const hero = setting.hero === "picture" && !heroImage ? "painting" : setting.hero;
  return {
    name,
    logoUrl: catalogueImageUrl(logo),
    logoDarkUrl: catalogueImageUrl(logo && logoDark),
    hero,
    heroUrl: hero === "picture" ? catalogueImageUrl(heroImage) : null,
    heroShade,
    accent,
    headerLinks,
    footerLinks,
    signIn,
  };
}

/** Whether the public pages show the picture; no other may be fetched. */
export function showsImage(setting: CatalogueSetting, name: string): boolean {
  const { logoUrl, logoDarkUrl, heroUrl } = catalogueLook(setting);
  return [logoUrl, logoDarkUrl, heroUrl].includes(catalogueImageUrl(name));
}

export const LinkSchema = z.strictObject({
  label: z.string().trim().min(1).max(MAX_LINK_LABEL),
  url: z
    .string()
    .trim()
    .max(MAX_LINK_URL)
    .refine(isLinkAddress, "Use a full address that starts with https://, http:// or mailto:."),
});

export const FeaturedSchema = z.strictObject({ type: z.enum(["map", "layer"]), id: z.uuid() });

/** The stored value, read leniently: a field that does not fit takes its default. */
const Stored = z.object({
  enabled: z.boolean().catch(false),
  listAll: z.boolean().catch(false),
  title: z.string().nullable().catch(null),
  intro: z.string().nullable().catch(null),
  name: z.string().nullable().catch(null),
  logo: z.string().regex(IMAGE_NAME).nullable().catch(null),
  logoDark: z.string().regex(IMAGE_NAME).nullable().catch(null),
  hero: z.enum(HEROES).catch("painting"),
  heroImage: z.string().regex(IMAGE_NAME).nullable().catch(null),
  heroShade: z.number().min(HERO_SHADE.min).max(HERO_SHADE.max).catch(HERO_SHADE.default),
  accent: z.string().regex(ACCENT).nullable().catch(null),
  about: z.string().max(MAX_ABOUT).nullable().catch(null),
  featured: z.array(FeaturedSchema).max(MAX_FEATURED).catch([]),
  headerLinks: z.array(LinkSchema).max(MAX_LINKS.header).catch([]),
  footerLinks: z.array(LinkSchema).max(MAX_LINKS.footer).catch([]),
  signIn: z.boolean().catch(true),
});

export function parseCatalogueSetting(value: unknown): CatalogueSetting {
  const parsed = Stored.safeParse(value ?? {});
  if (!parsed.success) return { ...CATALOGUE_DEFAULT };
  const { title, intro, name, about, ...rest } = parsed.data;
  return {
    ...rest,
    title: title?.trim() || null,
    intro: intro?.trim() || null,
    name: name?.trim() || null,
    about: about?.trim() || null,
  };
}

export interface SettingsService {
  catalogue(): Promise<CatalogueSetting>;
  /** Creates the row on the first change; changes only the given fields. */
  updateCatalogue(changes: CatalogueChanges): Promise<CatalogueSetting>;
}

export function createSettingsService(
  db: Db,
  options: { ttlMs?: number; now?: () => number } = {},
): SettingsService {
  const ttlMs = options.ttlMs ?? 10_000;
  const now = options.now ?? Date.now;
  let cached: { value: CatalogueSetting; at: number } | undefined;
  let loading: Promise<CatalogueSetting> | undefined;
  /** Bumped by every change, so a read that started before it does not overwrite it. */
  let generation = 0;

  async function load(): Promise<CatalogueSetting> {
    const [row] = await db
      .select({ value: schema.instanceSettings.value })
      .from(schema.instanceSettings)
      .where(sql`${schema.instanceSettings.key} = ${CATALOGUE_KEY}`);
    return row ? parseCatalogueSetting(row.value) : { ...CATALOGUE_DEFAULT };
  }

  return {
    async catalogue() {
      if (cached && now() - cached.at < ttlMs) return cached.value;
      const started = generation;
      loading ??= load()
        .then((value) => {
          if (started === generation) cached = { value, at: now() };
          return value;
        })
        .finally(() => {
          loading = undefined;
        });
      return loading;
    },

    async updateCatalogue(changes) {
      const patch = Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined),
      );
      // One statement: the first change creates the row from the defaults;
      // later ones merge only the given fields into what is stored.
      const [row] = await db
        .insert(schema.instanceSettings)
        .values({ key: CATALOGUE_KEY, value: { ...CATALOGUE_DEFAULT, ...patch } })
        .onConflictDoUpdate({
          target: schema.instanceSettings.key,
          set: {
            value: sql`${schema.instanceSettings.value} || ${JSON.stringify(patch)}::jsonb`,
            updatedAt: sql`now()`,
          },
        })
        .returning({ value: schema.instanceSettings.value });
      const value = parseCatalogueSetting(row?.value);
      generation++;
      cached = { value, at: now() };
      return value;
    },
  };
}
