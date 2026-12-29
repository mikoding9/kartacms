import { validate } from "@scalar/openapi-parser";
import { describe, expect, it } from "vitest";
import { agentDocument } from "../agents/document.js";
import { buildDocument } from "./document.js";
import { API_GROUP, PUB_GROUP } from "./groups.js";

describe("the generated documents are valid OpenAPI 3.1 (D-109)", () => {
  it.each([API_GROUP, PUB_GROUP])("$prefix", async (group) => {
    const doc = buildDocument(group, {
      version: "0.1.0",
      publicAppUrl: "https://maps.example.test",
    });
    const result = await validate(doc);
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("the short one for AI agents (D-244)", async () => {
    const result = await validate(agentDocument("https://maps.example.test"));
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
  });
});
