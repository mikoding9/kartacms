/**
 * The examples of the guide for AI agents (D-244), taken from the page and run as they
 * stand with bash and curl, by a publisher's key against the sample data (D-219).
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type ServerType, serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { TEST_APP_URL } from "../testing/api.js";
import { addPerson, addTeam } from "../testing/people.js";
import { type Bench, openBench } from "../testing/person-worlds.js";
import { adminUrl } from "../testing/pg.js";
import { loadSample } from "../testing/sample.js";
import { agentGuide } from "./guide.js";

const run = promisify(execFile);
/** The commands on the page, by the file that each is for. */
const [setup, ...examples] = [
  ...agentGuide().matchAll(/^```bash title="([\w-]+\.sh)"\n(.*?)^```$/gms),
].map(([, file = "", text = ""]) => ({ file, text }));

describe.skipIf(!adminUrl)("the guide's examples (integration, D-244)", () => {
  let bench: Bench;
  let server: ServerType;
  let user: CurrentUser;
  let dir: string;
  let env: Record<string, string | undefined>;

  beforeAll(async () => {
    bench = await openBench();
    const team = await addTeam(bench.testDb, "Agents");
    user = await addPerson(bench.testDb, "Pub", "publisher", [team]);
    const started = await bench.api.app.request("/api/sample", {
      method: "POST",
      headers: {
        "x-test-user": user.id,
        origin: TEST_APP_URL,
        "content-type": "application/json",
      },
      body: JSON.stringify({ teamId: team.id }),
    });
    expect(started.status).toBe(201);
    await loadSample(bench.testDb, user.id);
    const { secret } = await bench.api.apiKeys.createPersonalKey(
      { name: "Agent", access: "write", expiresAt: new Date(Date.now() + 86_400_000) },
      user.id,
    );
    await new Promise<void>((ready) => {
      server = serve({ fetch: bench.api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => ready());
    });
    dir = await mkdtemp(join(tmpdir(), "karta-agent-"));
    const { port } = server.address() as AddressInfo;
    env = { PATH: process.env.PATH, KARTA_URL: `http://127.0.0.1:${port}`, KARTA_KEY: secret };
    await writeFile(join(dir, setup?.file ?? ""), setup?.text ?? "");
  });
  afterAll(async () => {
    server?.close();
    if (dir) await rm(dir, { recursive: true });
    await bench?.close();
  });

  it("are a look at the data and three maps", () => {
    expect(setup?.file).toBe("karta.sh");
    expect(examples.map(({ file }) => file)).toEqual([
      "look.sh",
      "categories.sh",
      "classes.sh",
      "page.sh",
    ]);
  });

  it.each(examples)("$file runs as it stands", async ({ file, text }) => {
    const before = await bench.sql("select id from karta.maps");
    await writeFile(join(dir, file), text);
    const { stdout } = await run("bash", [file], { cwd: dir, env, timeout: 30_000 });
    const made = await bench.sql(
      "select id, slug, visibility, owner_id, design from karta.maps where id <> all($1)",
      [before.map(({ id }) => id)],
    );
    if (file === "look.sh") {
      expect(made).toEqual([]);
      return;
    }
    expect(made).toMatchObject([{ visibility: "private", owner_id: user.id }]);
    const [{ slug, design }] = made;
    expect(stdout).toContain(`"page": "${env.KARTA_URL}/m/${slug}"`);
    expect(stdout).toContain('"warnings": []');
    // Each number, chart and filter has something to show.
    const asking = (design?.panels ?? [])
      .flatMap((panel: { blocks: { id: string; type: string }[] }) => panel.blocks)
      .filter(({ type }: { type: string }) => ["number", "chart", "filter"].includes(type));
    expect(asking.length).toBe({ "categories.sh": 0, "classes.sh": 3, "page.sh": 1 }[file]);
    for (const { id } of asking) {
      const res = await fetch(`${env.KARTA_URL}/pub/maps/${slug}/data/${id}`, {
        headers: { authorization: `Bearer ${env.KARTA_KEY}` },
      });
      expect(await res.json(), id).toMatchObject({ rows: 1 });
    }
  });
});
