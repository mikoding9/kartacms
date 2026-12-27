// Shared by the speed tests: the stack of scripts/browser-tests-stack.sh, its admin,
// the API, uploads as the panel sends them, and a little arithmetic.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, openAsBlob, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const STACK = `${ROOT}.browser-tests`;

const envFile = `${STACK}/.env`;
const settings = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
/** A setting from the environment, else from the .env that the stack script wrote. */
export function setting(name) {
  const value = process.env[name] ?? settings.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];
  if (!value) throw new Error(`${name} is not set. Run scripts/browser-tests-stack.sh up first.`);
  return value;
}

export const APP = setting("KARTA_PUBLIC_APP_URL");
export const PROJECT = setting("COMPOSE_PROJECT_NAME");

/** Playwright, from the browser tests' package: the speed tests add no dependency. */
export function playwright() {
  const require = createRequire(`${ROOT}apps/karta-app/browser-tests/package.json`);
  return require("@playwright/test");
}

/** A session with the API. Without `signIn`, a visitor. */
export class Api {
  cookie = "";

  constructor(timeoutMs) {
    this.timeoutMs = timeoutMs;
  }

  async signIn(email = setting("KARTA_ADMIN_EMAIL"), password = setting("KARTA_ADMIN_PASSWORD")) {
    await this.call("POST", "/api/auth/sign-in/email", { email, password });
    return this;
  }

  /** The cookies, as Playwright's `addCookies` wants them. */
  cookies() {
    return this.cookie.split("; ").map((pair) => {
      const at = pair.indexOf("=");
      return { name: pair.slice(0, at), value: pair.slice(at + 1), url: APP };
    });
  }

  async raw(method, path, body) {
    const headers = { Origin: APP, cookie: this.cookie };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(APP + path, {
      method,
      headers,
      signal: this.timeoutMs === undefined ? undefined : AbortSignal.timeout(this.timeoutMs),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const set = res.headers.getSetCookie().map((c) => c.split(";")[0]);
    if (set.length) this.cookie = set.join("; ");
    return { res, text };
  }

  async call(method, path, body) {
    const { res, text } = await this.raw(method, path, body);
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  /** The time of a GET in milliseconds: the best of `rounds`, and the size of the answer. */
  async time(path, rounds = 5) {
    const times = [];
    let bytes = 0;
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      const { res, text } = await this.raw("GET", path);
      times.push(performance.now() - start);
      if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${text.slice(0, 200)}`);
      bytes = Buffer.byteLength(text);
    }
    times.sort((a, b) => a - b);
    return { ms: Math.round(times[0]), median: Math.round(times[times.length >> 1]), bytes };
  }

  /** Waits until a job has ended, and gives it. */
  async job(id, minutes = 60) {
    const end = Date.now() + minutes * 60_000;
    while (Date.now() < end) {
      const { job } = await this.call("GET", `/api/jobs/${id}`);
      if (job.status === "succeeded") return job;
      if (job.status === "failed" || job.status === "cancelled")
        throw new Error(`Job ${job.type} ${job.status}: ${JSON.stringify(job.error)}`);
      await wait(500);
    }
    throw new Error(`Job ${id} did not end within ${minutes} minutes`);
  }

  /**
   * Uploads a file as the panel does: straight to storage, in parts when it is large,
   * `partsAtOnce` at a time. Gives the layer's id and the seconds each half took.
   */
  async upload(path, contentType, partsAtOnce = 4) {
    const { size } = statSync(path);
    const blob = await openAsBlob(path);
    const started = performance.now();
    const sent = await this.call("POST", "/api/uploads", {
      filename: basename(path),
      size,
      contentType,
    });
    const url = `/api/uploads/${sent.upload.id}`;
    const put = async (to, body, headers) => {
      const res = await fetch(to, { method: "PUT", body, headers });
      if (!res.ok) throw new Error(`PUT to storage: ${res.status}`);
      return res.headers.get("etag");
    };
    let done = {};
    if (sent.method === "single") await put(sent.url, blob, sent.headers);
    else {
      const parts = [];
      let next = 1;
      const one = async () => {
        while (next <= sent.partCount) {
          const n = next++;
          const signed = await this.call("POST", `${url}/parts`, { partNumbers: [n] });
          const piece = blob.slice((n - 1) * sent.partSize, Math.min(size, n * sent.partSize));
          parts.push({ partNumber: n, etag: await put(signed.parts[0].url, piece) });
        }
      };
      await Promise.all(Array.from({ length: partsAtOnce }, one));
      done = { parts: parts.sort((a, b) => a.partNumber - b.partNumber) };
    }
    const uploaded = performance.now();
    const { job } = await this.call("POST", `${url}/complete`, done);
    const ended = await this.job(job.id);
    return {
      layerId: ended.layerIds[0],
      parts: sent.partCount ?? 1,
      uploadSeconds: (uploaded - started) / 1000,
      ingestSeconds: (performance.now() - uploaded) / 1000,
    };
  }
}

/** SQL as the database's owner, in the stack's own PostgreSQL. */
export function sql(text) {
  return execFileSync(
    "docker",
    [
      "compose",
      "exec",
      "-T",
      "postgres",
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-qAt",
      "-U",
      "postgres",
      "-d",
      "karta",
    ],
    { cwd: STACK, input: text, encoding: "utf8", maxBuffer: 1e8 },
  ).trim();
}

/**
 * Reads the stack's containers about once a second until `stop()`, which gives the most
 * memory (MB) and processor (%, 100 is one core) each one used, as `docker stats` shows
 * them, and the most connections karta-app had to PostgreSQL, busy ones and all.
 */
export function watch() {
  const memory = {};
  const cpu = {};
  const connections = { busy: 0, open: 0 };
  let on = true;
  const toMb = (text) => {
    const [, n, unit] = /^([\d.]+)([KMG])iB/.exec(text) ?? [];
    return Number(n) * { K: 1 / 1024, M: 1, G: 1024 }[unit];
  };
  const run = (command, args, options = {}) =>
    new Promise((resolve) => execFile(command, args, options, (_, out) => resolve(out ?? "")));
  const stats = (async () => {
    while (on) {
      const format = "{{.Name}} {{.MemUsage}} {{.CPUPerc}}";
      const out = await run("docker", ["stats", "--no-stream", "--format", format]);
      for (const line of out.split("\n")) {
        const [name, used, , , percent] = line.split(" ");
        if (!name?.startsWith(`${PROJECT}-`)) continue;
        const service = name.slice(PROJECT.length + 1).replace(/-\d+$/, "");
        memory[service] = Math.max(memory[service] ?? 0, Math.round(toMb(used)));
        cpu[service] = Math.max(cpu[service] ?? 0, Math.round(Number.parseFloat(percent)));
      }
      await wait(500);
    }
  })();
  const query =
    "SELECT count(*) FILTER (WHERE state <> 'idle'), count(*) FROM pg_stat_activity WHERE usename = 'karta_app'";
  const psql = [
    "compose",
    "exec",
    "-T",
    "postgres",
    "psql",
    "-qAt",
    "-F",
    " ",
    "-U",
    "postgres",
    "-d",
    "karta",
    "-c",
    query,
  ];
  const database = (async () => {
    while (on) {
      const [busy, open] = (await run("docker", psql, { cwd: STACK }))
        .trim()
        .split(" ")
        .map(Number);
      connections.busy = Math.max(connections.busy, busy || 0);
      connections.open = Math.max(connections.open, open || 0);
      await wait(500);
    }
  })();
  return async () => {
    on = false;
    await Promise.all([stats, database]);
    return { memory, cpu, connections };
  };
}

/** The value below which `part` of the sorted numbers lie. */
export const at = (sorted, part) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))];

/** One row of a Markdown table. */
export const row = (...cells) => `| ${cells.join(" | ")} |`;

export { wait };
