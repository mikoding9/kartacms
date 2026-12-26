/**
 * The totals of the blocks on a map's page (D-211, D-212). A block of the map's
 * design says what is worked out; whoever asks chooses only the box and the
 * values of that map's own filters.
 *
 * Bounded: each query has a short time limit, only a few run at once, so that
 * tiles always find a database connection, and an answer is kept for a minute.
 * A query that takes too long is an error, never a guess, and that is remembered
 * for as long.
 */
import {
  type BlockData,
  CHART_LINES,
  type DataBlock,
  type DataValue,
  FILTER_VALUES,
  type LineStep,
  partsLimit,
} from "@karta/job-types/map-data";
import { attributeKind } from "@karta/job-types/row-rule";
import { eq, type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { asker, forEveryone } from "../net/asker.js";
import { FairQueue } from "../net/fair-queue.js";
import { canonicalJson } from "../permissions/canonical.js";
import {
  type BoundsRow,
  boundsSql,
  histogramSql,
  type LineRow,
  lineSql,
  MAX_VALUE,
  type NumberRow,
  numberSql,
  type PartRow,
  partsSql,
  type StepRow,
  type TotalsSource,
} from "./totals-sql.js";

export interface TotalsService {
  /** Refused with `totals_timed_out` or `totals_busy` (503). */
  of(block: DataBlock, q: TotalsSource): Promise<BlockData>;
}

export interface TotalsOptions {
  /** KARTA_TOTALS_TIMEOUT_SECONDS. */
  timeoutMs?: number;
  /** Queries at once. */
  atOnce?: number;
  /** Those that may wait for their turn. */
  waiting?: number;
  ttlMs?: number;
  /** Answers kept. */
  kept?: number;
  now?: () => number;
}

const tooSlow = () =>
  new ApiError(
    503,
    "totals_timed_out",
    "There is too much data to add up here in time. Zoom in, or choose fewer rows.",
  );
const busy = () =>
  new ApiError(503, "totals_busy", "Too many people ask for totals just now. Try again soon.");

/** A field's value from its text; `inexact` when it can't be chosen. */
export function fieldValue(
  layer: Pick<CachedLayer, "attributes">,
  field: string,
  text: string | null,
): { value: DataValue; inexact?: true } {
  if (text === null) return { value: null };
  const kind = attributeKind(layer.attributes.find((a) => a.name === field)?.type ?? "");
  if (kind === "boolean") return { value: text === "true" };
  if (kind === "number") {
    const value = Number(text);
    const exact =
      Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    return exact ? { value } : { value: text, inexact: true };
  }
  return text.length > MAX_VALUE
    ? { value: `${text.slice(0, MAX_VALUE)}…`, inexact: true }
    : { value: text };
}

/** Steps that end at round numbers: about `wanted` of them, and never more than twice that. */
export function roundSteps(
  lo: number,
  hi: number,
  wanted: number,
  whole: boolean,
): { from: number; step: number; steps: number } {
  const raw = (hi - lo) / wanted;
  if (!(raw > 0)) return { from: lo, step: 1, steps: 1 };
  const power = 10 ** Math.floor(Math.log10(raw));
  let step = ([1, 2, 5, 10].find((m) => m * power >= raw * 0.999) ?? 10) * power;
  if (whole) step = Math.max(1, Math.round(step));
  // 0.1 * 3 is not 0.3: a step below 1 divides by its inverse, which is whole.
  const round = (n: number) => (step < 1 ? n / Math.round(1 / step) : n * step);
  // As in the SQL: 0.3 / 0.1 is just below 3.
  const at = (value: number) => Math.floor(value / step + 1e-9);
  const first = at(lo);
  return { from: round(first), step, steps: at(hi) - first + 1 };
}

const DAY_MS = 86_400_000;
const STEP_DAYS: [LineStep, number][] = [
  ["day", 1],
  ["week", 7],
  ["month", 30],
  ["year", 365],
];
/** Points of one line, at most, whatever the author chose; except years, of which there are few. */
const MAX_POINTS = 1000;

/** The author's step, or one that suits the dates; a longer one where there would be too many. */
export function lineStep(lo: string, hi: string, chosen: LineStep | undefined): LineStep {
  const days = (Date.parse(hi) - Date.parse(lo)) / DAY_MS;
  const most = chosen ? MAX_POINTS : 120;
  const start = STEP_DAYS.findIndex(([step]) => step === (chosen ?? "day"));
  const found = STEP_DAYS.slice(start).find(([, length]) => days / length <= most);
  return found?.[0] ?? "year";
}

const NUMBER = (text: string | null) => (text === null ? null : Number(text));
const WHOLE_TYPES = new Set(["smallint", "integer", "bigint"]);

type Run = <T>(statement: SQL) => Promise<T[]>;

async function work(block: DataBlock, q: TotalsSource, run: Run): Promise<BlockData> {
  const { layer } = q;
  const bounds = async (field: string) =>
    (await run<BoundsRow>(boundsSql(q, field)))[0] ?? { n: 0, lo: null, hi: null };
  const parts = async (
    field: string,
    measure: Parameters<typeof partsSql>[2],
    limit: number,
  ): Promise<BlockData> => {
    const found = await run<PartRow>(partsSql(q, field, measure, limit));
    const rest = found.find((row) => row.rest);
    return {
      kind: "parts",
      rows: found.reduce((sum, row) => sum + row.n, 0),
      parts: found
        .filter((row) => !row.rest)
        .map((row) => ({ ...fieldValue(layer, field, row.k), y: row.y })),
      rest: rest ? { values: rest.many, y: rest.y } : null,
    };
  };

  if (block.type === "number") {
    const [row] = await run<NumberRow>(numberSql(q, block.measure));
    const field = block.measure?.field;
    const type = layer.attributes.find((a) => a.name === field)?.type;
    const text = row?.v ?? null;
    const isDate = type !== undefined && attributeKind(type) !== "number";
    return { kind: "number", rows: row?.n ?? 0, value: isDate ? text : NUMBER(text) };
  }
  if (block.type === "filter") {
    if (block.form === "values") return parts(block.field, undefined, FILTER_VALUES);
    if (block.form === "switch") return parts(block.field, undefined, 3);
    const { n, lo, hi } = await bounds(block.field);
    return block.form === "range"
      ? { kind: "range", rows: n, min: NUMBER(lo), max: NUMBER(hi) }
      : { kind: "dates", rows: n, min: lo, max: hi };
  }
  if (block.form === "histogram") {
    const { n, lo, hi } = await bounds(block.field);
    if (lo === null || hi === null) {
      return { kind: "histogram", rows: n, from: 0, step: 1, counts: [] };
    }
    const type = layer.attributes.find((a) => a.name === block.field)?.type ?? "";
    const at = roundSteps(
      Number(lo),
      Number(hi),
      block.steps ?? 15,
      WHOLE_TYPES.has(type.trim().toLowerCase()),
    );
    const counts = Array<number>(at.steps).fill(0);
    for (const { step, n } of await run<StepRow>(histogramSql(q, block.field, at)))
      counts[step] = n;
    return { kind: "histogram", rows: n, from: at.from, step: at.step, counts };
  }
  if (block.form === "line") {
    const { n, lo, hi } = await bounds(block.field);
    const every = lo && hi ? lineStep(lo, hi, block.every) : (block.every ?? "day");
    if (!lo) return { kind: "line", rows: n, every, lines: [] };
    const found = await run<LineRow>(
      lineSql(q, block.field, every, block.measure, block.by, CHART_LINES),
    );
    const lines = new Map<
      number,
      { value: DataValue; rest?: true; points: [string, number | null][] }
    >();
    for (const { d, line, k, y } of found) {
      const own =
        lines.get(line) ??
        (line === 0
          ? { value: null, rest: true as const, points: [] }
          : { value: block.by ? fieldValue(layer, block.by, k).value : null, points: [] });
      lines.set(line, own);
      own.points.push([d, y]);
    }
    const order = [...lines].sort(([a], [b]) => (a || Infinity) - (b || Infinity));
    return { kind: "line", rows: n, every, lines: order.map(([, line]) => line) };
  }
  return parts(block.field, block.measure, partsLimit(block));
}

/** The longest that a block waits for its turn. */
const MAX_WAIT_MS = 30_000;

/**
 * Runs at most `atOnce` at a time, fairly between the addresses that ask
 * (D-223); past `waiting` more, or half of them from one address, refuses.
 */
function turns(atOnce: number, waiting: number) {
  const queue = new FairQueue({
    slots: atOnce,
    waiting,
    waitingEach: Math.ceil(waiting / 2),
    maxWaitMs: MAX_WAIT_MS,
  });
  return async <T>(task: () => Promise<T>): Promise<T> => {
    const leave = await queue.enter(asker()?.address ?? "").catch(() => {
      throw busy();
    });
    try {
      return await task();
    } finally {
      leave();
    }
  };
}

/**
 * What the answer depends on; how a block looks isn't part of it. The table is,
 * as the catalog cache may still name the old one after a re-ingest.
 */
function keyOf(
  block: DataBlock,
  { layer, rowFilter, filters, bbox }: TotalsSource,
  revision: number,
): string {
  const { look, show, id, heading, folded, ...asked } = block as DataBlock &
    Record<string, unknown>;
  const table = [layer.id, revision, layer.sourceSchema, layer.sourceTable];
  return canonicalJson([asked, table, rowFilter, filters, bbox?.box ?? null]);
}

export function createTotalsService(db: Db, options: TotalsOptions = {}): TotalsService {
  const { timeoutMs = 3000, atOnce = 3, waiting = 100, ttlMs = 60_000, kept = 2000 } = options;
  const now = options.now ?? Date.now;
  const inTurn = turns(atOnce, waiting);
  const answers = new Map<string, { answer: Promise<BlockData>; until: number }>();

  const ask = (block: DataBlock, q: TotalsSource) =>
    inTurn(() =>
      db
        .transaction(
          async (tx) => {
            await tx.execute(
              sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`,
            );
            return work(
              block,
              q,
              async <T>(statement: SQL) => (await tx.execute(statement)).rows as T[],
            );
          },
          { accessMode: "read only" },
        )
        .catch((e: unknown) => {
          throw pgError(e)?.code === "57014" ? tooSlow() : e;
        }),
    );

  return {
    async of(block, q) {
      // Not a tile: one short query more tells of a change at once (rule 4).
      const [found] = await db
        .select({ revision: schema.layers.revision })
        .from(schema.layers)
        .where(eq(schema.layers.id, q.layer.id));
      const key = keyOf(block, q, found?.revision ?? 0);
      const known = answers.get(key);
      if (known && known.until > now()) return known.answer;
      const answer = forEveryone(() => ask(block, q));
      answers.delete(key);
      answers.set(key, { answer, until: now() + ttlMs });
      for (const old of answers.keys()) {
        if (answers.size <= kept) break;
        answers.delete(old);
      }
      answer.catch((e: unknown) => {
        // Too slow will be so again; any other failure may pass.
        if (e instanceof ApiError && e.code === "totals_timed_out") return;
        if (answers.get(key)?.answer === answer) answers.delete(key);
      });
      return answer;
    },
  };
}
