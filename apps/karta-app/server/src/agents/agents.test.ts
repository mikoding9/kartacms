/** What an AI agent is given (D-244): `/llms.txt`, the guide and the short API description. */
import { PageBlockSchema } from "@karta/job-types/map-design";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { API_GROUP, PUB_GROUP } from "../openapi/groups.js";
import { agentRoutes } from "../routes/agents.js";
import { AGENT_OPERATIONS, agentDocument } from "./document.js";
import { agentGuide } from "./guide.js";
import { llmsTxt } from "./llms.js";

const URL_ = "https://maps.example.org";
const doc = agentDocument(`${URL_}/`) as {
  servers: unknown;
  security: unknown;
  paths: Record<string, Record<string, { operationId: string; description: string }>>;
  components: { schemas: Record<string, unknown> };
};
const routes = [API_GROUP, PUB_GROUP].flatMap((group) =>
  group.routes.map((route) => ({ ...route, at: `${group.prefix}${route.path}` })),
);

describe("the short API description", () => {
  it("is small enough to read whole", () => {
    expect(Buffer.byteLength(JSON.stringify(doc))).toBeLessThan(100_000);
  });

  it("has every call it names, each of them stable", () => {
    const has = Object.values(doc.paths).flatMap((path) =>
      Object.values(path).map((operation) => operation.operationId),
    );
    expect(has.sort()).toEqual([...AGENT_OPERATIONS].sort());
    const chosen = routes.filter((route) => AGENT_OPERATIONS.has(route.operationId));
    expect(chosen.filter((route) => route.stability !== "stable")).toEqual([]);
    for (const operation of Object.values(doc.paths["/api/maps/{id}"] ?? {})) {
      expect(operation.description).not.toContain("**API key:** none");
    }
  });

  it("names this server, and the key as the way in", () => {
    expect(doc.servers).toEqual([{ url: URL_ }]);
    expect(doc.security).toEqual([{ apiKeyBearer: [] }]);
  });

  it("refers to nothing that isn't there", () => {
    const text = JSON.stringify(doc);
    const refs = [...text.matchAll(/"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(refs.length).toBeGreaterThan(20);
    expect(refs.filter((name) => !(name in doc.components.schemas))).toEqual([]);
    expect(text).not.toMatch(/D-\d{3}/);
  });
});

describe("the guide", () => {
  it("begins with its title, without the website's front matter", () => {
    expect(agentGuide()).toMatch(/^# Make maps with an AI agent\n\n[A-Z]/);
  });

  it("calls only what the short description has", () => {
    const calls = [...agentGuide().matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/[^`?]+)/g)];
    expect(calls.length).toBeGreaterThan(8);
    const unknown = calls
      .map(([, method = "", path = ""]) => ({ method: method.toLowerCase(), path }))
      .filter(({ method, path }) => !doc.paths[path]?.[method]);
    expect(unknown).toEqual([]);
  });
});

describe("the guide's table of blocks", () => {
  it("names each type of block with all its settings, and no others", () => {
    const [, table = ""] = agentGuide().split("| `type` | Must have | May have |");
    const said =
      table
        .split("\n\n")[0]
        ?.split("\n")
        .filter((line) => /^\| `/.test(line)) ?? [];
    const { oneOf = [] } = z.toJSONSchema(PageBlockSchema, { io: "input" }) as {
      oneOf?: { properties: Record<string, { const?: string }>; required: string[] }[];
    };
    const blocks = oneOf.filter(({ properties }) => properties.type?.const !== "closed");
    expect(blocks.length).toBeGreaterThan(10);
    for (const { properties, required } of blocks) {
      const type = properties.type?.const ?? "";
      const [types = "", must = "", may = ""] =
        said
          .find((line) => line.split("|")[1]?.includes(`\`${type}\``))
          ?.split("|")
          .slice(1) ?? [];
      expect(types, type).not.toBe("");
      for (const name of Object.keys(properties)) {
        if (["id", "type", "show", "look"].includes(name)) continue;
        expect(required.includes(name) ? must : must + may, `${type}.${name}`).toContain(
          `\`${name}\``,
        );
      }
    }
  });
});

describe("/llms.txt", () => {
  const text = llmsTxt(`${URL_}/`);

  it("follows the convention: a title, a summary, then lists of links", () => {
    expect(text).toMatch(/^# Karta\n\n> .+\n\n/);
    const lists = text.split(/^## .+$/m).slice(1);
    expect(lists).toHaveLength(2);
    for (const line of lists.join("").trim().split(/\n+/)) {
      expect(line).toMatch(/^- \[[^\]]+\]\(https:\/\/[^)]+\): .+/);
    }
  });

  it("links to what is served", async () => {
    const app = new Hono().route("/api", agentRoutes(URL_));
    const links = [...text.matchAll(/\((https:[^)]+\/api\/agents\/[^)]+)\)/g)].map((m) => m[1]);
    expect(links).toHaveLength(2);
    for (const link of links) {
      const res = await app.request(link ?? "");
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    }
  });
});
