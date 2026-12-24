// With ../background/hatchet.ts, the worker side, the only module that imports the
// Hatchet SDK (the same one-module rule as storage).
import { HatchetClient, type JsonObject } from "@hatchet-dev/typescript-sdk/v1";
import type { HatchetSettings } from "../config.js";
import type { JobQueue, RunState } from "./queue.js";

/** How long enqueueing may take before the job is marked failed. */
const ENQUEUE_TIMEOUT_MS = 15_000;

/** How long asking for or cancelling a run may take. */
const REQUEST_TIMEOUT_MS = 10_000;

const RUN_STATES = new Map<unknown, RunState>([
  ["QUEUED", "active"],
  ["RUNNING", "active"],
  ["COMPLETED", "ended"],
  ["FAILED", "ended"],
  ["CANCELLED", "cancelled"],
]);

/** A status this version does not know is an error, never a lost run. */
export function runStateOf(status: unknown): RunState {
  const state = RUN_STATES.get(status);
  if (!state) throw new Error(`Hatchet answered an unknown run status: ${String(status)}`);
  return state;
}

/**
 * Whether the REST client's error is Hatchet saying it has no such run: a 404
 * with exactly its message. Any other 404 (a gateway's, a wrong URL's) says
 * nothing about the run.
 */
export function isMissingRun(error: unknown): boolean {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  if (response?.status !== 404) return false;
  return (response.data as { message?: unknown } | null | undefined)?.message === "not found";
}

/** Rejects after ms milliseconds with a short message. */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A job queue on Hatchet. The task name is the job type and the input is the
 * payload exactly as its JSON Schema defines it (rule 9). Creating the client
 * opens no connection; the first enqueue does.
 */
export function createHatchetQueue(settings: HatchetSettings): JobQueue {
  const hatchet = HatchetClient.init({
    token: settings.token,
    host_port: settings.hostPort,
    tls_config: { tls_strategy: settings.tlsStrategy },
    ...(settings.apiUrl ? { api_url: settings.apiUrl } : {}),
    log_level: "WARN",
  });
  return {
    async enqueue(task, input, metadata) {
      const ref = await withTimeout(
        // The payload is JSON: it came from, and is stored in, a jsonb column.
        hatchet.runNoWait(
          task,
          input as JsonObject,
          metadata ? { additionalMetadata: metadata } : {},
        ),
        ENQUEUE_TIMEOUT_MS,
        "enqueueing on Hatchet",
      );
      return withTimeout(ref.getWorkflowRunId(), ENQUEUE_TIMEOUT_MS, "enqueueing on Hatchet");
    },
    async cancel(runId) {
      await withTimeout(
        hatchet.runs.cancel({ ids: [runId] }),
        REQUEST_TIMEOUT_MS,
        "cancelling on Hatchet",
      );
    },
    async runState(runId) {
      let status: unknown;
      try {
        status = await withTimeout(
          hatchet.runs.get_status(runId),
          REQUEST_TIMEOUT_MS,
          "asking Hatchet for a run",
        );
      } catch (e) {
        if (isMissingRun(e)) return "unknown";
        throw e;
      }
      return runStateOf(status);
    },
  };
}
