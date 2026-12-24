/** This process: memory, CPU and event loop, under the names Prometheus users know (D-183). */
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Family } from "./text.js";

const RESOLUTION_MS = 20;

export function createProcessMetrics(): () => Family[] {
  const delay = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  delay.enable();
  const startedAt = Date.now() / 1000 - process.uptime();
  const gauge = (name: string, help: string, value: number): Family => ({
    name,
    help,
    type: "gauge",
    samples: [{ value }],
  });
  // Node measures the time between two ticks of a timer: its own interval is no lag.
  const lag = (ns: number) => Math.max(0, ns / 1e9 - RESOLUTION_MS / 1000);

  return () => {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const p99 = lag(delay.percentile(99));
    const max = lag(delay.max);
    delay.reset();
    return [
      gauge("process_resident_memory_bytes", "Memory of the process.", memory.rss),
      gauge("nodejs_heap_size_used_bytes", "JavaScript heap in use.", memory.heapUsed),
      gauge("nodejs_heap_size_total_bytes", "JavaScript heap reserved.", memory.heapTotal),
      gauge("nodejs_external_memory_bytes", "Memory of buffers, tiles included.", memory.external),
      {
        name: "process_cpu_seconds_total",
        help: "CPU time used, user and system.",
        type: "counter",
        samples: [{ value: (cpu.user + cpu.system) / 1e6 }],
      },
      gauge("process_start_time_seconds", "When the process started, in Unix time.", startedAt),
      gauge(
        "nodejs_eventloop_lag_p99_seconds",
        "How late the event loop ran, 99th percentile since the last scrape.",
        p99,
      ),
      gauge(
        "nodejs_eventloop_lag_max_seconds",
        "How late the event loop ran, at worst since the last scrape.",
        max,
      ),
    ];
  };
}
