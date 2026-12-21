/**
 * For tests: checks a real response against the description of its route
 * (D-109), so the documents cannot drift from what the API answers.
 */
import { expect } from "vitest";
import { z } from "zod";
import { API_GROUP, PUB_GROUP } from "../openapi/groups.js";
import type { RouteDoc } from "../openapi/types.js";

const routes = new Map<string, RouteDoc>(
  [...API_GROUP.routes, ...PUB_GROUP.routes].map((r) => [r.operationId, r]),
);

/**
 * Fails unless `body` (as JSON: dates become strings) matches the response
 * schema `operationId` describes for `status`. Response objects are strict,
 * so a field the description leaves out fails too.
 */
export function expectDocumented(operationId: string, status: number, body: unknown): void {
  const route = routes.get(operationId);
  expect(route, `no route described as ${operationId}`).toBeDefined();
  const doc = route?.responses[status as keyof RouteDoc["responses"]];
  expect(doc?.schema, `${operationId} describes no JSON body for ${status}`).toBeDefined();
  const parsed = doc?.schema?.safeParse(JSON.parse(JSON.stringify(body)));
  if (parsed && !parsed.success) {
    expect.fail(
      `${operationId} ${status} does not match its description:\n${z.prettifyError(parsed.error)}`,
    );
  }
}
