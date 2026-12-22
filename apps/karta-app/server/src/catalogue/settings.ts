/**
 * Instance settings an admin changes in the panel (D-122), one row per key in
 * `karta.instance_settings`. Only `catalogue` so far: `{ enabled, title, intro }`.
 *
 * The setting is read on every catalogue request, viewer page and root file,
 * so it is kept in memory. A change through this replica clears it at once;
 * other replicas see it within the TTL (10 s by default).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

export const CATALOGUE_KEY = "catalogue";
export const MAX_CATALOGUE_TITLE = 100;
export const MAX_CATALOGUE_INTRO = 1000;

export interface CatalogueSetting {
  enabled: boolean;
  title: string | null;
  intro: string | null;
}

/** A missing row: the catalogue is off (D-122). */
export const CATALOGUE_DEFAULT: CatalogueSetting = { enabled: false, title: null, intro: null };

export interface CatalogueChanges {
  enabled?: boolean | undefined;
  title?: string | null | undefined;
  intro?: string | null | undefined;
}

/** The stored value, read leniently: a field that does not fit takes its default. */
const Stored = z.object({
  enabled: z.boolean().catch(false),
  title: z.string().nullable().catch(null),
  intro: z.string().nullable().catch(null),
});

export function parseCatalogueSetting(value: unknown): CatalogueSetting {
  const parsed = Stored.safeParse(value ?? {});
  if (!parsed.success) return { ...CATALOGUE_DEFAULT };
  const { enabled, title, intro } = parsed.data;
  return { enabled, title: title?.trim() || null, intro: intro?.trim() || null };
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
      const patch: Record<string, unknown> = {};
      if (changes.enabled !== undefined) patch.enabled = changes.enabled;
      if (changes.title !== undefined) patch.title = changes.title;
      if (changes.intro !== undefined) patch.intro = changes.intro;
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
