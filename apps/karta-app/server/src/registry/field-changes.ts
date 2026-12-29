/**
 * Changing the fields of an uploaded layer (D-178) and starting a layer empty
 * (D-179). This side asks who may, checks what can be checked, and records the
 * job in the same transaction; the worker changes the table and the catalogue
 * together, and checks again under the layer's lock.
 */

import { blockFields } from "@karta/job-types/map-data";
import { and, asc, eq, isNotNull, or, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { refuseKey } from "../keys/use.js";
import { readableBy } from "../maps/readers.js";
import { assertManages } from "../permissions/manage.js";
import { refuseRecipe } from "../recipes/made.js";
import { assertUploadTeam, uploadRights } from "../uploads/access.js";
import { ruleAttributes, STYLE_USES, type StyleUse, styleColumns, styleUses } from "./columns.js";
import {
  checkedFields,
  checkedName,
  MAX_FIELDS,
  type NewField,
  nameTaken,
  refuseTaken,
  tooManyFields,
} from "./field-names.js";
import type { Layer } from "./layers.js";
import { layerBusy, refuseOpenJobs, refuseScheduled } from "./open-jobs.js";

/** Who asks; a change trusts only the id and the key. */
export type FieldActor = Pick<CurrentUser, "id" | "isAdmin" | "teams" | "key">;

export const USAGE_SETTINGS = ["fields", "search", "time", "featureId"] as const;

/** What names a field, as the person asking may know it. */
export interface FieldUsage {
  /** `uses`: what for, as each is drawn differently without the field (D-229). */
  styles: { id: string; name: string; uses: StyleUse[] }[];
  /** Maps whose filter names it, that the person reads. */
  maps: { id: string; title: string }[];
  /** How many more maps do, that they can't read. */
  otherMaps: number;
  /** Maps with a style of their own that names it (D-205): how many, never which. */
  mapStyles: number;
  /** What those styles use it for, all together. */
  mapStyleUses: StyleUse[];
  /** Maps with a number, chart or filter of it on their page (D-211): how many, never which. */
  mapBlocks: number;
  /** Teams whose row rule names it: how many, never which. */
  rowRules: number;
  settings: (typeof USAGE_SETTINGS)[number][];
}

export const GEOMETRY_TYPES = ["point", "line", "polygon"] as const;

export interface EmptyLayer {
  title: string;
  /** The team that gets the layer, as for an upload (D-169). */
  teamId: string | null;
  geometryType: (typeof GEOMETRY_TYPES)[number];
  fields: NewField[];
}

export interface FieldChangeService {
  add(layerId: string, field: NewField, actor: FieldActor): Promise<JobRow>;
  rename(layerId: string, name: string, newName: string, actor: FieldActor): Promise<JobRow>;
  /** 409 field_in_use, with the usage, while a row rule, a map's filter or the feature id needs it. */
  remove(layerId: string, name: string, actor: FieldActor): Promise<JobRow>;
  /** The route's guard has checked that they manage the layer. */
  usage(layerId: string, name: string, actor: FieldActor): Promise<FieldUsage>;
  createEmpty(input: EmptyLayer, user: FieldActor): Promise<JobRow>;
}

/**
 * How long a freed name rests: longer than any replica's catalog may lag
 * (D-044). Until then a rule there could still say the old name, also one that
 * is gone by now, and would test another field that took it. The worker has the
 * same.
 */
const NAME_REST_SECONDS = 90;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createFieldChangeService(
  db: Db,
  options: { dataSchema: string; jobs: Pick<JobService, "record" | "enqueue"> },
): FieldChangeService {
  const { jobs, dataSchema } = options;

  /** 422 for a table that Karta doesn't own, and for what has no fields to change. */
  function assertChangeable(layer: Layer): void {
    if (
      layer.kind !== "vector" ||
      layer.sourceType !== "upload" ||
      layer.sourceSchema !== dataSchema ||
      !layer.sourceTable
    ) {
      throw new ApiError(
        422,
        "fields_not_supported",
        "Only an uploaded vector layer can have its fields changed.",
      );
    }
  }

  function assertField(layer: Layer, name: string): void {
    if (
      name === layer.primaryKey ||
      name === layer.geometryColumn ||
      !layer.attributes.some((a) => a.name === name)
    ) {
      throw new ApiError(404, "field_not_found", `The layer has no field "${name}".`);
    }
  }

  /** Refuses a name another column has, or that a row rule could take for another column. */
  async function assertFree(
    tx: DbOrTx,
    layer: Layer,
    name: string,
    renamed: string | null,
  ): Promise<void> {
    const columns = [
      ...layer.attributes.map((a) => a.name),
      ...(layer.primaryKey ? [layer.primaryKey] : []),
      ...(layer.geometryColumn ? [layer.geometryColumn] : []),
    ];
    refuseTaken(
      name,
      columns.filter((c) => c !== renamed),
    );
    const rules = await rowRules(tx, layer.id);
    if (rules.some((rule) => ruleAttributes(rule).has(name))) {
      throw nameTaken(`A row rule on this layer still uses "${name}". Choose another name.`);
    }
    const [freed] = await tx
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.layerId, layer.id),
          eq(schema.jobs.type, "layer_fields"),
          eq(schema.jobs.status, "succeeded"),
          sql`${schema.jobs.finishedAt} > now() - make_interval(secs => ${NAME_REST_SECONDS}::float8)`,
          sql`${schema.jobs.payload}->>'action' in ('rename', 'remove')`,
          sql`${schema.jobs.payload}->>'name' = ${name}`,
          // Renamed back: it is the same column.
          sql`not coalesce(${schema.jobs.payload}->>'new_name' = ${renamed}::text, false)`,
        ),
      )
      .limit(1);
    if (freed) {
      throw layerBusy(
        `"${name}" was another field's name until a moment ago. Try again in two minutes.`,
      );
    }
  }

  async function rowRules(tx: DbOrTx, layerId: string): Promise<unknown[]> {
    const rows = await tx
      .select({ rule: schema.permissions.rowFilter })
      .from(schema.permissions)
      .where(and(eq(schema.permissions.layerId, layerId), isNotNull(schema.permissions.rowFilter)));
    return rows.map((r) => r.rule);
  }

  async function usageOf(
    tx: DbOrTx,
    layer: Layer,
    name: string,
    actor: Pick<FieldActor, "id" | "isAdmin" | "teams">,
  ): Promise<FieldUsage> {
    const reader = { ...actor, teamIds: actor.teams.map((t) => t.id) };
    const styles = await tx
      .select({ id: schema.styles.id, name: schema.styles.name, spec: schema.styles.spec })
      .from(schema.styles)
      .where(eq(schema.styles.layerId, layer.id))
      .orderBy(asc(schema.styles.name), asc(schema.styles.id));
    const filtered = await tx
      .select({
        id: schema.maps.id,
        title: schema.maps.title,
        filter: schema.mapLayers.filter,
        style: schema.mapLayers.style,
        design: schema.maps.design,
        seen: sql<boolean>`${readableBy(reader) ?? sql`true`}`,
      })
      .from(schema.mapLayers)
      .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
      .where(
        and(
          eq(schema.mapLayers.layerId, layer.id),
          or(
            isNotNull(schema.mapLayers.filter),
            isNotNull(schema.mapLayers.style),
            isNotNull(schema.maps.design),
          ),
        ),
      )
      .orderBy(asc(schema.maps.title), asc(schema.maps.id));
    const using = filtered.filter((m) => ruleAttributes(m.filter).has(name));
    const maps = using.filter((m) => m.seen).map(({ id, title }) => ({ id, title }));
    const rules = await rowRules(tx, layer.id);
    const named: Record<(typeof USAGE_SETTINGS)[number], boolean> = {
      fields: layer.fields.some((f) => f.name === name) || layer.popupTitle === name,
      search: layer.searchAttributes.includes(name),
      time: layer.timeAttribute === name,
      featureId: layer.featureIdColumn === name,
    };
    return {
      styles: styles
        .filter((s) => styleColumns(s.spec).has(name))
        .map((style) => ({
          id: style.id,
          name: style.name,
          uses: styleUses(style.spec, name),
        })),
      maps,
      otherMaps: using.length - maps.length,
      mapStyles: filtered.filter((m) => styleColumns(m.style).has(name)).length,
      mapStyleUses: STYLE_USES.filter((use) =>
        filtered.some((m) => styleUses(m.style, name).includes(use)),
      ),
      mapBlocks: filtered.filter((m) => blockFields(m.design, layer.id).has(name)).length,
      rowRules: rules.filter((rule) => ruleAttributes(rule).has(name)).length,
      settings: USAGE_SETTINGS.filter((s) => named[s]),
    };
  }

  /** One change: the person's right, then `check` on the locked layer, then its job. */
  async function change(
    layerId: string,
    actor: FieldActor,
    check: (
      tx: DbOrTx,
      layer: Layer,
      isAdmin: boolean,
    ) => Promise<
      | { action: "add"; name: string; type: NewField["type"] }
      | { action: "rename"; name: string; new_name: string }
      | { action: "remove"; name: string }
    >,
  ): Promise<JobRow> {
    const job = await transact(db, async (tx) => {
      const { layer, isAdmin } = await assertManages(tx, actor, layerId);
      assertChangeable(layer);
      await refuseRecipe(tx, layer.id);
      await refuseScheduled(tx, layer.id);
      const payload = await check(tx, layer, isAdmin);
      await refuseOpenJobs(tx, layer.id, [
        "layer_fields",
        "vector_ingest",
        "vector_tile_build",
        // An export reads the fields by name when it runs; one more does it no harm.
        ...(payload.action === "add" ? [] : (["export"] as const)),
      ]);
      return jobs.record(tx, {
        type: "layer_fields",
        payload: { layer_id: layer.id, ...payload },
        layerId: layer.id,
        createdBy: actor.id,
      });
    });
    return jobs.enqueue(job); // after commit (D-061)
  }

  return {
    async add(layerId, field, actor) {
      return change(layerId, actor, async (tx, layer) => {
        const name = checkedName(field.name);
        await assertFree(tx, layer, name, null);
        if (layer.attributes.filter((a) => a.name !== layer.primaryKey).length >= MAX_FIELDS) {
          throw tooManyFields();
        }
        return { action: "add", name, type: field.type };
      });
    },

    async rename(layerId, name, given, actor) {
      refuseKey(actor, "An API key can add a field, but not rename one. Sign in instead.");
      return change(layerId, actor, async (tx, layer) => {
        assertField(layer, name);
        const newName = checkedName(given);
        if (newName === name) throw nameTaken("The field already has this name.");
        await assertFree(tx, layer, newName, name);
        if (layer.mode === "published") {
          throw new ApiError(
            409,
            "layer_published",
            "A published layer's field can't be renamed. Switch the layer to live or cached first.",
          );
        }
        return { action: "rename", name, new_name: newName };
      });
    },

    async remove(layerId, name, actor) {
      refuseKey(actor, "An API key can add a field, but not remove one. Sign in instead.");
      return change(layerId, actor, async (tx, layer, isAdmin) => {
        assertField(layer, name);
        const usage = await usageOf(tx, layer, name, { ...actor, isAdmin });
        const maps = usage.maps.length + usage.otherMaps;
        const by = [
          ...(usage.settings.includes("featureId") ? ["it is the layer's feature id"] : []),
          ...(usage.rowRules > 0 ? ["a row rule uses it"] : []),
          ...(maps > 0 ? ["a map's filter uses it"] : []),
        ];
        if (by.length > 0) {
          throw new ApiError(
            409,
            "field_in_use",
            `"${name}" can't be removed: ${by.join(", and ")}.`,
            { usage },
          );
        }
        return { action: "remove", name };
      });
    },

    async usage(layerId, name, actor) {
      const [layer] = UUID.test(layerId)
        ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
        : [];
      if (!layer) throw notThere("layer", layerId);
      assertChangeable(layer);
      assertField(layer, name);
      return usageOf(db, layer, name, actor);
    },

    async createEmpty(input, user) {
      const job = await transact(db, async (tx) => {
        await assertUploadTeam(tx, await uploadRights(tx, user), input.teamId);
        const fields = checkedFields(input.fields);
        return jobs.record(tx, {
          type: "layer_create",
          payload: {
            title: input.title,
            ...(input.teamId === null ? {} : { team_id: input.teamId }),
            geometry_type: input.geometryType,
            fields,
          },
          createdBy: user.id,
        });
      });
      return jobs.enqueue(job);
    },
  };
}
