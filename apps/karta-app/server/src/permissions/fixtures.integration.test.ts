/**
 * The shared row-rule fixtures (D-098), run through the TypeScript validator
 * and compiler against PostgreSQL. The worker runs the same file through
 * karta_worker/rules.py, so the two compilers stay in step.
 */
import { readFileSync } from "node:fs";
import { type RowRule, validateRowRule } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { compileRowRule } from "./compile.js";

interface Fixtures {
  table: {
    columns: { name: string; type: string }[];
    geometry: string;
    rows: Record<string, unknown>[];
  };
  cases: { name: string; rule: RowRule; matches: number[] }[];
  invalid?: { name: string; rule: unknown }[];
}

const fixtures = JSON.parse(
  readFileSync(
    new URL("../../../../../packages/schemas/rules/fixtures/row_rules.json", import.meta.url),
    "utf8",
  ),
) as Fixtures;

/** The column types the fixtures may use: fixed SQL text, never taken from the file. */
const TYPES: Record<string, SQL> = {
  integer: sql.raw("integer"),
  bigint: sql.raw("bigint"),
  numeric: sql.raw("numeric"),
  real: sql.raw("real"),
  "double precision": sql.raw("double precision"),
  text: sql.raw("text"),
  boolean: sql.raw("boolean"),
  date: sql.raw("date"),
  "timestamp with time zone": sql.raw("timestamp with time zone"),
  timestamptz: sql.raw("timestamp with time zone"),
  uuid: sql.raw("uuid"),
};

function typeOf(name: string): SQL {
  const type = TYPES[name];
  if (!type) throw new Error(`The fixtures use a column type the runner does not know: ${name}`);
  return type;
}

const { columns, geometry, rows } = fixtures.table;
const table = sql`public.${sql.identifier("row_rule_fixtures")}`;
const layer = { attributes: columns, geometryColumn: geometry, srid: 4326 };

describe("the fixture file", () => {
  it("has cases and every row has an id", () => {
    expect(fixtures.cases.length).toBeGreaterThan(0);
    expect(rows.every((r) => typeof r.id === "number")).toBe(true);
  });

  it.each(fixtures.cases.map((c) => [c.name, c.rule] as const))(
    "the validator accepts %s",
    (_name, rule) => {
      const check = validateRowRule(rule, columns);
      expect(check.ok ? [] : check.errors).toEqual([]);
    },
  );

  it.each((fixtures.invalid ?? []).map((c) => [c.name, c.rule] as const))(
    "the validator refuses %s",
    (_name, rule) => {
      expect(validateRowRule(rule, columns).ok).toBe(false);
    },
  );
});

describe.skipIf(!adminUrl)("the shared row-rule fixtures (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = createDb(testDb.urlFor("superuser"), "10s");
    const defs = columns.map((c) => sql`${sql.identifier(c.name)} ${typeOf(c.type)}`);
    defs.push(sql`${sql.identifier(geometry)} geometry(Geometry, 4326)`);
    await db.execute(sql`create table ${table} (${sql.join(defs, sql`, `)})`);
    for (const row of rows) {
      const values = columns.map((c) => {
        const value = row[c.name];
        return value === null || value === undefined
          ? sql`null`
          : sql`${typeof value === "string" ? value : JSON.stringify(value)}::${typeOf(c.type)}`;
      });
      const geom = row[geometry];
      values.push(typeof geom === "string" ? sql`ST_GeomFromText(${geom}::text, 4326)` : sql`null`);
      const names = [...columns.map((c) => c.name), geometry].map((n) => sql.identifier(n));
      await db.execute(
        sql`insert into ${table} (${sql.join(names, sql`, `)}) values (${sql.join(values, sql`, `)})`,
      );
    }
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it.each(fixtures.cases.map((c) => [c.name, c.rule, c.matches] as const))(
    "%s",
    async (_name, rule, matches) => {
      const where = compileRowRule(rule, layer);
      const result = await db.execute<{ id: number }>(
        sql`select t.${sql.identifier("id")} as id from ${table} t where ${where} order by 1`,
      );
      expect(result.rows.map((r) => Number(r.id))).toEqual([...matches].sort((a, b) => a - b));
    },
  );
});
