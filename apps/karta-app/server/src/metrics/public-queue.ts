import type { QueueRejection } from "../net/fair-queue.js";
import type { Family, Sample } from "./text.js";

const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30, Infinity];

export function createPublicQueueMetrics() {
  // Store each wait in one bucket. The scrape adds the buckets up.
  const buckets = bounds.map(() => ({ count: 0 }));
  const rejections: Record<QueueRejection, number> = {
    full: 0,
    client_limit: 0,
    timeout: 0,
    cancelled: 0,
  };
  let totalSeconds = 0;

  return {
    waited(seconds: number): void {
      const bucket = buckets[bounds.findIndex((bound) => seconds <= bound)];
      if (bucket) bucket.count++;
      totalSeconds += seconds;
    },
    rejected(reason: QueueRejection): void {
      rejections[reason]++;
    },
    families(waiting: number): Family[] {
      let cumulative = 0;
      const durations: Sample[] = bounds.map((bound, index) => {
        cumulative += buckets[index]?.count ?? 0;
        return {
          suffix: "_bucket",
          labels: { le: Number.isFinite(bound) ? String(bound) : "+Inf" },
          value: cumulative,
        };
      });
      durations.push(
        { suffix: "_sum", value: totalSeconds },
        { suffix: "_count", value: cumulative },
      );

      return [
        {
          name: "karta_public_db_queue_waiting",
          help: "Public database queries waiting to be admitted on this replica.",
          type: "gauge",
          samples: [{ value: waiting }],
        },
        {
          name: "karta_public_db_queue_wait_seconds",
          help: "Time spent waiting by public database queries admitted from the queue.",
          type: "histogram",
          samples: durations,
        },
        {
          name: "karta_public_db_queue_rejected_total",
          help: "Public database queries turned away or removed from the queue, by reason.",
          type: "counter",
          samples: Object.entries(rejections).map(([reason, value]) => ({
            labels: { reason },
            value,
          })),
        },
      ];
    },
  };
}
