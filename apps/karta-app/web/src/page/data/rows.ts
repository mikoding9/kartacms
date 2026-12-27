/**
 * Getting what a number, a chart or a filter shows (D-211): asked again when the
 * map stands still elsewhere, or a visitor filters. What is drawn stays until the
 * new answer is there, and an answer to an older question is dropped.
 */
import type { BlockData, Choices, DataBlock } from "@karta/job-types/map-data";
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useMemo, useRef, useState } from "react";
import { tokenHeader } from "../../map/transformRequest.ts";
import { usePage } from "../context.ts";

export interface RowsQuery {
  /** What is in view; undefined for the whole layer. */
  bbox: string | undefined;
  choices: Choices;
}
export type AskRows = (
  block: DataBlock,
  query: RowsQuery,
  signal: AbortSignal,
) => Promise<BlockData>;

/** What the page's blocks need of the layers' rows. */
export interface PageRows {
  /** Null where nothing can be asked. Must be stable while its answers are. */
  ask: AskRows | null;
  choices: Choices;
  /** Null takes the block's choice away. */
  onChoose: (blockId: string, choice: Choices[string] | null) => void;
}

const LOAD_FAILED = "This could not be loaded. Reload the page to try again.";

/** Why there is no answer; the text is for people. */
export class RowsError extends Error {
  /** Worth asking again by itself. */
  readonly passing: boolean;
  constructor(message: string, passing = false) {
    super(message);
    this.passing = passing;
  }
}

/** Reads an answer of the server. */
export async function readRows(answer: Response): Promise<BlockData> {
  const body = (await answer.json().catch(() => null)) as
    | (BlockData & { error?: string; message?: string })
    | null;
  if (answer.ok && body?.kind) return body;
  const passing = answer.status === 429 || body?.error === "totals_busy";
  throw new RowsError(
    passing
      ? "Too much is asked just now. It tries again in a moment."
      : body?.message && answer.status !== 401
        ? body.message
        : LOAD_FAILED,
    passing,
  );
}

/** Asks an address that has the block's id at its end, as the visitor's page and the preview do. */
export function askAt(
  base: string,
  getToken: () => string | undefined,
  fetchImpl: typeof fetch,
): AskRows {
  // Under /api/ it is a draft's page, whose reader is signed in.
  const own = base.startsWith("/api/");
  return async (block, { bbox, choices }, signal) => {
    const query = new URLSearchParams();
    if (bbox !== undefined) query.set("bbox", bbox);
    if (Object.keys(choices).length > 0) query.set("filters", JSON.stringify(choices));
    const url = `${base}${encodeURIComponent(block.id)}${query.size > 0 ? `?${query}` : ""}`;
    return readRows(
      await fetchImpl(url, {
        credentials: own ? "same-origin" : "omit",
        headers: tokenHeader(url, getToken()),
        signal,
      }),
    );
  };
}

const wrap = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;

/** The box as the server reads it, with no more digits than the zoom needs. */
export function boxText(west: number, south: number, east: number, north: number): string {
  const digits = Math.min(7, Math.max(1, Math.ceil(-Math.log10(Math.max(east - west, 1e-7))) + 3));
  const whole = east - west >= 360;
  return [
    whole ? -180 : wrap(west),
    Math.max(-90, south),
    whole ? 180 : wrap(east),
    Math.min(90, north),
  ]
    .map((n) => String(Number(n.toFixed(digits))))
    .join(",");
}

/** What is in view, once the map stands still; undefined until it is known. */
function useBox(map: MapLibreMap | null, wanted: boolean): string | undefined {
  const [box, setBox] = useState<string>();
  useEffect(() => {
    if (!map || !wanted) return;
    const look = () => {
      const bounds = map.getBounds();
      setBox(boxText(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()));
    };
    // Before its style, the map isn't where it opens. Not `isStyleLoaded`: that is also false while
    // tiles load, and `style.load` doesn't come again.
    if (map.getStyle()) look();
    map.on("style.load", look);
    map.on("moveend", look);
    map.on("resize", look);
    return () => {
      map.off("style.load", look);
      map.off("moveend", look);
      map.off("resize", look);
    };
  }, [map, wanted]);
  return box;
}

const PAUSE_MS = 200;
const AGAIN_MS = 5000;

export interface Rows {
  data: BlockData | null;
  problem: string | null;
  /** A new answer is on its way. */
  waiting: boolean;
}

/** What the block shows now. */
export function useRows(block: DataBlock): Rows {
  const { rows, map } = usePage();
  const inView = block.type !== "filter" && block.rows !== "all";
  const box = useBox(map, inView);
  const [state, setState] = useState<Rows>({ data: null, problem: null, waiting: true });
  const { ask, choices } = rows;
  // How it looks doesn't change what it shows.
  const asked = useMemo(() => {
    const looks = [
      "look",
      "show",
      "heading",
      "folded",
      "text",
      "label",
      "size",
      "align",
      "color",
      "colors",
    ];
    return JSON.stringify(block, (key, value) => (looks.includes(key) ? undefined : value));
  }, [block]);
  const chosen = JSON.stringify(choices);
  const latest = useRef({ block, choices });
  latest.current = { block, choices };

  useEffect(() => {
    void asked;
    void chosen;
    if (!ask || (inView && box === undefined)) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = () => {
      ask(
        latest.current.block,
        { bbox: inView ? box : undefined, choices: latest.current.choices },
        stop.signal,
      ).then(
        (data) => {
          if (!stop.signal.aborted) setState({ data, problem: null, waiting: false });
        },
        (error: unknown) => {
          if (stop.signal.aborted) return;
          const known = error instanceof RowsError;
          // Never the old number under a new view.
          setState({
            data: null,
            problem: known ? error.message : LOAD_FAILED,
            waiting: false,
          });
          if (known && error.passing) timer = setTimeout(load, AGAIN_MS);
        },
      );
    };
    setState((now) => (now.waiting ? now : { ...now, waiting: true }));
    timer = setTimeout(load, PAUSE_MS);
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [ask, asked, chosen, inView, box]);
  return state;
}
