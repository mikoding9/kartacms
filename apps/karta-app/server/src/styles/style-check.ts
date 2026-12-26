/**
 * Whether a document from another server is a MapLibre style. MapLibre's own
 * check takes time that grows with the square of some documents, so it runs in
 * a thread of its own, with a time limit (D-223): a request never waits for
 * another one's basemap.
 */
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const TIME_LIMIT_MS = 5000;
const MAX_MEMORY_MB = 256;
const MAX_ERRORS = 3;
const MAX_ERROR_LENGTH = 300;

const VALIDATOR = createRequire(import.meta.url).resolve("@maplibre/maplibre-gl-style-spec");

/** Text, not a file: it runs the same from source and from the build. */
const THREAD = `
const { parentPort, workerData } = require("node:worker_threads");
const { validateStyleMin } = require(workerData.validator);
const errors = validateStyleMin(workerData.style);
parentPort.postMessage({
  count: errors.length,
  first: errors.slice(0, ${MAX_ERRORS}).map((e) => String(e.message).slice(0, ${MAX_ERROR_LENGTH})),
});
`;

interface Verdict {
  count: number;
  first: string[];
}

function validate(style: unknown, timeLimitMs: number): Promise<Verdict> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(THREAD, {
      eval: true,
      workerData: { validator: VALIDATOR, style },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: MAX_MEMORY_MB },
    });
    const end = (settle: () => void) => {
      clearTimeout(timer);
      settle();
      void worker.terminate();
    };
    const timer = setTimeout(
      () => end(() => reject(new Error("checking it takes too long"))),
      timeLimitMs,
    );
    worker.once("message", (verdict: Verdict) => end(() => resolve(verdict)));
    worker.once("error", () => end(() => reject(new Error("it could not be checked"))));
    worker.once("exit", () => end(() => reject(new Error("it could not be checked"))));
  });
}

/** Why `json` is not a usable style, or undefined when it is. */
export async function checkStyle(
  json: unknown,
  timeLimitMs: number = TIME_LIMIT_MS,
): Promise<string | undefined> {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return "not a JSON object";
  }
  const s = json as Record<string, unknown>;
  if (s.version !== 8) return "not a version 8 style";
  if (typeof s.sources !== "object" || s.sources === null || Array.isArray(s.sources)) {
    return "no sources object";
  }
  if (!Array.isArray(s.layers)) return "no layers array";
  let verdict: Verdict;
  try {
    verdict = await validate(json, timeLimitMs);
  } catch (err) {
    return err instanceof Error ? err.message : "it could not be checked";
  }
  if (verdict.count === 0) return undefined;
  const more = verdict.count > MAX_ERRORS ? ` (+${verdict.count - MAX_ERRORS} more)` : "";
  return `invalid style: ${verdict.first.join("; ")}${more}`;
}
