/** How a replica stops (D-185), with a real server. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "./auth/guard.js";
import { JobEventHub } from "./jobs/events.js";
import { eventRoutes } from "./routes/events.js";
import { type ShutdownOptions, shutDown } from "./shutdown.js";

const never = () => new Promise<never>(() => {});

describe("shutDown", () => {
  let server: http.Server;
  let release: () => void;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  /** A server with an event stream, an answer that waits for `release`, and one that never ends. */
  async function start() {
    const hub = new JobEventHub();
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("user", { id: "u", role: "admin", isAdmin: true } as never);
      await next();
    });
    app.route("/api", eventRoutes(hub));
    app.get("/slow", async (c) => {
      await held;
      return c.text("done");
    });
    app.get("/endless", (c) => c.body(new ReadableStream({ start: (s) => s.enqueue("a") })));
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () =>
        resolve(),
      ) as http.Server;
    });
    const agent = new http.Agent({ keepAlive: true });
    /** Resolves once the answer has begun, or for `slow` once it was asked for. */
    const get = (path: string) => {
      const req = http.get({
        agent,
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        path,
      });
      const begun = new Promise<http.IncomingMessage>((resolve, reject) => {
        req.on("response", resolve).on("error", reject);
      });
      return begun;
    };
    const ended = (res: http.IncomingMessage) =>
      new Promise<string>((resolve) => {
        let text = "";
        res.on("data", (d) => {
          text += d;
        });
        res.on("end", () => resolve(text)).on("error", () => resolve("cut"));
      });
    return { hub, get, ended };
  }

  function stop(values: Partial<ShutdownOptions> = {}) {
    const exit = vi.fn();
    const log = vi.fn();
    const end = vi.fn(async () => {});
    const begun = Date.now();
    const done = shutDown({ server, stops: {}, end, exit, log, ...values }).then(
      () => Date.now() - begun,
    );
    return { done, exit, log, end };
  }

  it("ends the event streams at once, and lets a request under way finish", async () => {
    const { hub, get, ended } = await start();
    const stream = ended(await get("/api/events"));
    const slow = get("/slow").then(ended);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { done, exit, log, end } = stop({ stops: { events: () => hub.stop() } });
    // Not cut: it ends as streams do.
    expect(await stream).toContain("event: ping");
    expect(exit).not.toHaveBeenCalled();
    release();
    expect(await slow).toBe("done");
    // The connections were to be kept alive, and hold nothing up.
    expect(await done).toBeLessThan(2_000);
    expect(end).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it("cuts what is still open after its time", async () => {
    const { get, ended } = await start();
    const endless = ended(await get("/endless"));
    const { done, end } = stop({ requestsMs: 100 });
    expect(await endless).toBe("cut");
    expect(await done).toBeLessThan(2_000);
    expect(end).toHaveBeenCalledOnce();
  });

  it("exits at the limit when something never answers, and says what", async () => {
    await start();
    const other = vi.fn(async () => {});
    const { done, exit, log, end } = stop({
      limitMs: 100,
      stops: {
        stuck: never,
        broken: () => Promise.reject(new Error("no answer")),
        none: () => undefined,
        other,
      },
    });
    expect(await done).toBeLessThan(2_000);
    expect(other).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat()).toEqual([
      "Shutting down: broken: no answer",
      "Stopped without waiting any longer for: stuck.",
    ]);
  });
});
