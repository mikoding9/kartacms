// The only module that imports the Hatchet SDK (the same one-module rule as storage).
import { HatchetClient, type JsonObject } from "@hatchet-dev/typescript-sdk/v1";
import type { HatchetSettings } from "../config.js";
import type { JobQueue } from "./queue.js";

/** How long enqueueing may take before the job is marked failed. */
const ENQUEUE_TIMEOUT_MS = 15_000;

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
    async enqueue(task, input) {
      const ref = await withTimeout(
        // The payload is JSON: it came from, and is stored in, a jsonb column.
        hatchet.runNoWait(task, input as JsonObject),
        ENQUEUE_TIMEOUT_MS,
        "enqueueing on Hatchet",
      );
      return withTimeout(ref.getWorkflowRunId(), ENQUEUE_TIMEOUT_MS, "enqueueing on Hatchet");
    },
    async cancel(runId) {
      await withTimeout(hatchet.runs.cancel({ ids: [runId] }), 10_000, "cancelling on Hatchet");
    },
  };
}
