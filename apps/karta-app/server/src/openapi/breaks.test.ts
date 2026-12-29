/** Each promise of docs/api-stability.md (D-220), with the smallest documents that show it. */
import { describe, expect, it } from "vitest";
import { errorCodes, findBreaks, judge, type OpenApiDocument, parseNamedBreaks } from "./breaks.ts";
import { buildDocument } from "./document.js";
import { API_GROUP, PUB_GROUP } from "./groups.js";

type Json = Record<string, unknown>;

const json = (schema: Json) => ({ content: { "application/json": { schema } } });
const object = (properties: Json, required = Object.keys(properties), rest: Json = {}) => ({
  type: "object",
  properties,
  required,
  ...rest,
});
const text = { type: "string" };
const whole = { type: "integer" };
const nothing = { type: "null" };
const oneOf = (...values: string[]) => ({ type: "string", enum: values });
const orNull = (schema: Json) => ({ anyOf: [schema, nothing] });
const error = (...codes: string[]) => ({
  description: codes.map((c) => `\`${c}\`: When \`${c}\`: happens.`).join("\n\n"),
  ...json(object({ error: text, message: text })),
});

const doc = (operation: Json, schemas: Record<string, Json> = {}, path = "/jobs/{id}") =>
  ({
    servers: [{ url: "/api" }],
    paths: { [path]: { post: { operationId: "run", ...operation } } },
    components: { schemas },
  }) as OpenApiDocument;

/** The breaks between two operations, without the operation's name. */
const between = (before: Json, after: Json) =>
  findBreaks(doc(before), doc(after)).map((b) => b.replace(/^`POST \/api\/jobs\/\{id\}`:? /, ""));
const answers = (before: Json, after: Json) =>
  between({ responses: { 200: json(before) } }, { responses: { 200: json(after) } });
const requests = (before: Json, after: Json) =>
  between({ requestBody: json(before) }, { requestBody: json(after) });
const query = (parameter: Json) => ({
  parameters: [{ name: "limit", in: "query", required: false, schema: whole, ...parameter }],
});
const errors = (responses: Json) => ({ responses });

describe("operations", () => {
  const stable = { "x-stability-level": "stable" };
  const internal = { "x-stability-level": "internal" };
  const none: OpenApiDocument = { paths: {} };

  it("may be added, not removed or moved", () => {
    expect(findBreaks(none, doc(stable))).toEqual([]);
    expect(findBreaks(doc(stable), none)).toEqual(["`POST /api/jobs/{id}` is gone"]);
    expect(findBreaks(doc({}), doc({}, {}, "/tasks/{id}"))).toEqual([
      "`POST /api/jobs/{id}` is gone",
    ]);
  });

  it("may not get another operationId, which generated clients use", () => {
    expect(between({}, { operationId: "start" })).toEqual([
      "its operationId is `start`, was `run`",
    ]);
  });

  it("may call a path parameter something else, which no request shows", () => {
    const path = (name: string) => ({ parameters: [{ name, in: "path", required: true }] });
    expect(findBreaks(doc(path("id")), doc(path("job"), {}, "/jobs/{job}"))).toEqual([]);
  });

  it("are left out while internal, and may become stable but not internal", () => {
    const gone = { responses: { 200: json(object({})) } };
    const was = { responses: { 200: json(object({ a: text })) } };
    expect(between({ ...was, ...internal }, { ...gone, ...internal })).toEqual([]);
    expect(between({ ...was, ...internal }, { ...gone, ...stable })).toEqual([]);
    expect(findBreaks(doc(internal), none)).toEqual([]);
    expect(between(stable, internal)).toEqual(["is internal now"]);
  });

  it("are left out while experimental, and never become that again (D-254)", () => {
    const experimental = { "x-stability-level": "experimental" };
    const was = { responses: { 200: json(object({ a: text })) } };
    expect(between({ ...was, ...experimental }, { responses: {}, ...experimental })).toEqual([]);
    expect(findBreaks(doc(experimental), none)).toEqual([]);
    expect(between(experimental, stable)).toEqual([]);
    expect(between(stable, experimental)).toEqual(["is experimental now"]);
  });

  it("know the mark of v0.8.1, `x-internal-use`", () => {
    const old = { "x-internal-use": true };
    expect(findBreaks(doc(old), none)).toEqual([]);
    expect(findBreaks(doc({}), doc(internal))).toEqual(["`POST /api/jobs/{id}` is internal now"]);
  });

  it("may be deprecated", () => {
    expect(between({}, { deprecated: true })).toEqual([]);
  });

  it("keep each way to sign in", () => {
    const session = { sessionCookie: [] };
    const key = { apiKeyBearer: [] };
    expect(between({ security: [session, key] }, { security: [session] })).toEqual([
      "no longer takes `apiKeyBearer`",
    ]);
    expect(between({ security: [] }, { security: [session] })).toEqual(["needs signing in now"]);
    expect(between({ security: [{}, key] }, { security: [key] })).toEqual(["needs signing in now"]);
    expect(between({ security: [session] }, { security: [session, key] })).toEqual([]);
    expect(between({ security: [session] }, { security: [] })).toEqual([]);
  });
});

describe("parameters", () => {
  it("may be added when optional", () => {
    expect(between({}, query({}))).toEqual([]);
    expect(between({}, query({ required: true }))).toEqual([
      "query parameter `limit`: is new and required",
    ]);
  });

  it("may not be removed, renamed, required or narrowed", () => {
    expect(between(query({}), {})).toEqual(["query parameter `limit`: is gone"]);
    expect(between(query({}), query({ name: "size" }))).toEqual([
      "query parameter `limit`: is gone",
    ]);
    expect(between(query({}), query({ required: true }))).toEqual([
      "query parameter `limit`: is required now",
    ]);
    expect(between(query({ required: true }), query({}))).toEqual([]);
    expect(between(query({}), query({ schema: { ...whole, maximum: 100 } }))).toEqual([
      "query parameter `limit`: has a tighter `maximum`: 100, was none",
    ]);
  });
});

describe("defaults", () => {
  const limit = (value: Json, description = "") =>
    query({ schema: { ...whole, ...value }, description });
  const field = (schema: Json) => object({ a: { ...text, ...schema } }, []);

  it("of a parameter stay, and may be named where they weren't", () => {
    expect(between(limit({ default: 50 }), limit({ default: 100 }))).toEqual([
      "query parameter `limit`: has another default: `100`, was `50`",
    ]);
    expect(between(limit({ default: 50 }), limit({}))).toEqual([
      "query parameter `limit`: no longer has the default `50`",
    ]);
    expect(between(limit({}), limit({ default: 50 }))).toEqual([]);
    expect(between(limit({ default: 50 }), limit({ default: 50 }))).toEqual([]);
  });

  it("of a field in a request stay; in an answer they say nothing", () => {
    expect(requests(field({ default: "x" }), field({ default: "y" }))).toEqual([
      "body: `a` has another default: `y`, was `x`",
    ]);
    expect(requests(field({ default: "x" }), field({}))).toEqual([
      "body: `a` no longer has the default `x`",
    ]);
    expect(requests(field({}), field({ default: "x" }))).toEqual([]);
    expect(answers(field({ default: "x" }), field({ default: "y" }))).toEqual([]);
  });

  it("are read from the description too", () => {
    expect(between(limit({}, "1 to 200; 50 by default."), limit({}, "20 by default."))).toEqual([
      "query parameter `limit`: has another default: `20`, was `50`",
    ]);
    expect(between(limit({}, "50 by default."), limit({ default: 50 }))).toEqual([]);
    expect(
      requests(field({ description: "`x` by default." }), field({ description: "Or `y`." })),
    ).toEqual(["body: `a` no longer has the default `x`"]);
  });
});

describe("a request's body", () => {
  it("may get optional fields, not required ones", () => {
    expect(requests(object({}), object({ a: text }, []))).toEqual([]);
    expect(requests(object({}), object({ a: text }))).toEqual(["body: `a` is new and required"]);
    expect(requests(object({ a: text }, []), object({ a: text }))).toEqual([
      "body: `a` is required now",
    ]);
    expect(requests(object({ a: text }), object({ a: text }, []))).toEqual([]);
  });

  it("keeps its fields, at any depth", () => {
    const deep = (fields: Json) => object({ list: { type: "array", items: object(fields, []) } });
    expect(requests(deep({ a: text }), deep({}))).toEqual(["body: `list[].a` is gone"]);
  });

  it("may take more types and values, not fewer", () => {
    const a = (schema: Json) => object({ a: schema });
    expect(requests(a(text), a(orNull(text)))).toEqual([]);
    expect(requests(a(orNull(text)), a(text))).toEqual([
      "body: `a` has another type: `string`, was `string` or `null`",
    ]);
    expect(requests(a(whole), a({ type: "number" }))).toEqual([]);
    expect(requests(a({ type: "number" }), a(whole))).toEqual([
      "body: `a` has another type: `integer`, was `number`",
    ]);
    expect(requests(a(oneOf("x")), a(oneOf("x", "y")))).toEqual([]);
    expect(requests(a(oneOf("x")), a(text))).toEqual([]);
    expect(requests(a(oneOf("x", "y")), a(oneOf("x")))).toEqual(["body: `a` refuses `y` now"]);
    expect(requests(a(text), a(oneOf("x")))).toEqual([
      "body: `a` takes only listed values now, was any `string`",
    ]);
    expect(requests(a({ type: "boolean" }), a({ type: "boolean", const: true }))).toEqual([
      "body: `a` refuses `false` now",
    ]);
    expect(requests(a({}), a(text))).toEqual(["body: `a` has another type: `string`, was `any`"]);
  });

  it.each([
    ["minLength", 1, 2],
    ["minimum", 0, 1],
    ["minItems", 1, 2],
    ["maxLength", 9, 8],
    ["maximum", 9, 8],
    ["maxItems", 9, 8],
  ])("may loosen %s, not tighten it", (limit, loose, tight) => {
    const type = limit.endsWith("Items")
      ? "array"
      : limit.endsWith("Length")
        ? "string"
        : "integer";
    const a = (value?: number) => ({ type, ...(value === undefined ? {} : { [limit]: value }) });
    expect(requests(a(tight), a(loose))).toEqual([]);
    expect(requests(a(tight), a())).toEqual([]);
    expect(requests(a(loose), a(tight))).toEqual([
      `body: has a tighter \`${limit}\`: ${tight}, was ${loose}`,
    ]);
    expect(requests(a(), a(tight))).toEqual([
      `body: has a tighter \`${limit}\`: ${tight}, was none`,
    ]);
  });

  it("may drop a pattern or a format, not get another", () => {
    const pattern = { type: "string", pattern: "^a" };
    expect(requests(pattern, text)).toEqual([]);
    expect(requests(text, pattern)).toEqual(["body: has another `pattern`"]);
    const uuid = { type: "string", format: "uuid" };
    expect(requests(uuid, text)).toEqual([]);
    expect(requests(text, uuid)).toEqual(["body: has another format: `uuid`, was none"]);
  });

  it("goes on taking unknown fields and free keys", () => {
    const closed = object({}, [], { additionalProperties: false });
    const table = object({}, [], { additionalProperties: text });
    expect(requests(object({}), closed)).toEqual(["body: refuses unknown fields now"]);
    expect(requests(closed, object({}))).toEqual([]);
    expect(requests(object({}), table)).toEqual([
      "body: takes unknown fields of one type only now",
    ]);
    expect(requests(table, closed)).toEqual(["body: no longer has free keys"]);
  });

  it("may become possible, not required, and keeps its media type", () => {
    const body = json(object({}));
    expect(between({}, { requestBody: body })).toEqual([]);
    expect(between({}, { requestBody: { ...body, required: true } })).toEqual([
      "body: is new and required",
    ]);
    expect(between({ requestBody: body }, { requestBody: { ...body, required: true } })).toEqual([
      "body: is required now",
    ]);
    expect(between({ requestBody: body }, {})).toEqual(["body: is gone"]);
    expect(
      between({ requestBody: body }, { requestBody: { content: { "text/csv": {} } } }),
    ).toEqual(["body: `application/json` is gone"]);
  });
});

describe("an answer", () => {
  it("may get fields, and keeps those it has", () => {
    expect(answers(object({}), object({ a: text }))).toEqual([]);
    expect(answers(object({ a: text }), object({}))).toEqual(["answer 200: `a` is gone"]);
    // Also one that wasn't always there.
    expect(answers(object({ a: text }, []), object({}))).toEqual(["answer 200: `a` is gone"]);
    expect(answers(object({ a: text }), object({ b: text }))).toEqual(["answer 200: `a` is gone"]);
    expect(answers(object({ a: text }), object({ a: text }, []))).toEqual([
      "answer 200: `a` can be missing now",
    ]);
    expect(answers(object({ a: text }, []), object({ a: text }))).toEqual([]);
  });

  it("keeps the type of each field", () => {
    const a = (schema: Json) => object({ a: schema });
    expect(answers(a(text), a(object({ id: text })))).toEqual([
      "answer 200: `a` has another type: `object`, was `string`",
    ]);
    expect(answers(a(text), a(orNull(text)))).toEqual([
      "answer 200: `a` has another type: `string` or `null`, was `string`",
    ]);
    expect(answers(a(text), a({ type: ["string", "null"] }))).toHaveLength(1);
    expect(answers(a(orNull(text)), a({ type: ["string", "null"] }))).toEqual([]);
    expect(answers(a(orNull(text)), a(text))).toEqual([]);
    expect(answers(a(orNull(text)), a(nothing))).toHaveLength(1);
    expect(answers(a({ type: "number" }), a(whole))).toEqual([]);
    expect(answers(a(whole), a({ type: "number" }))).toHaveLength(1);
    expect(answers(a(text), a({}))).toHaveLength(1);
    expect(answers(a({}), a(text))).toEqual([]);
  });

  it("may get enum values, and keeps those it has", () => {
    expect(answers(oneOf("x"), oneOf("x", "y"))).toEqual([]);
    expect(answers(oneOf("x", "y"), oneOf("x"))).toEqual(["answer 200: is no longer `y`"]);
    expect(answers({ type: "string", const: "x" }, oneOf("x", "y"))).toEqual([]);
    expect(answers({ const: "x" }, { const: "y" })).toEqual(["answer 200: is no longer `x`"]);
  });

  it("keeps formats; limits promise nothing", () => {
    const time = { type: "string", format: "date-time" };
    expect(answers(time, text)).toEqual(["answer 200: has another format: none, was `date-time`"]);
    expect(answers(text, time)).toEqual([]);
    expect(answers({ ...text, maxLength: 9 }, { ...text, maxLength: 99 })).toEqual([]);
    expect(answers({ ...text, maxLength: 99 }, { ...text, maxLength: 9 })).toEqual([]);
  });

  it("is compared inside lists, tuples, tables and null", () => {
    const pair = (...prefixItems: Json[]) => ({ type: "array", prefixItems });
    expect(answers({ type: "array", items: text }, { type: "array", items: whole })).toEqual([
      "answer 200: `[]` has another type: `integer`, was `string`",
    ]);
    expect(answers(pair(text, text), pair(text, whole))).toEqual([
      "answer 200: `[1]` has another type: `integer`, was `string`",
    ]);
    expect(answers(pair(text, text), pair(text))).toEqual([
      "answer 200: has another length: 1, was 2",
    ]);
    const table = (additionalProperties: Json, propertyNames: Json = text) =>
      object({}, [], { additionalProperties, propertyNames });
    expect(answers(table(text), table(whole))).toEqual([
      "answer 200: `[any key]` has another type: `integer`, was `string`",
    ]);
    expect(answers(table(text, oneOf("x", "y")), table(text, oneOf("x")))).toEqual([
      "answer 200: `[key]` is no longer `y`",
    ]);
    expect(answers(orNull(object({ a: text })), orNull(object({})))).toEqual([
      "answer 200: `a` is gone",
    ]);
    expect(answers(orNull(object({})), orNull(object({ a: text })))).toEqual([]);
  });

  it("may get another form when a field tells the forms apart", () => {
    const form = (type: string, fields: Json = {}) =>
      object({ type: { type: "string", const: type }, ...fields });
    const forms = (...anyOf: Json[]) => ({ anyOf });
    const bar = form("bar", { x: text });
    expect(answers(forms(bar, form("pie")), forms(bar, form("pie"), form("map")))).toEqual([]);
    expect(answers(bar, forms(bar, form("pie")))).toEqual([]);
    expect(answers(forms(bar, form("pie")), forms(bar))).toEqual([
      "answer 200: `type` is no longer `pie`",
    ]);
    expect(answers(forms(form("pie"), bar), forms(form("bar"), form("pie")))).toEqual([
      "answer 200: `[type=bar].x` is gone",
    ]);
    // Without such a field, a client can't know what it got.
    const a = object({ a: text });
    expect(answers(forms(a, form("pie")), forms(a, form("pie"), object({ b: text })))).not.toEqual(
      [],
    );
    expect(requests(forms(a, object({ b: text })), forms(a))).not.toEqual([]);
    expect(requests(forms(a), forms(a, object({ b: text })))).toEqual([]);
  });

  it("keeps its statuses, media types and headers", () => {
    const ok = json(object({}));
    expect(between(errors({ 200: ok, 204: {} }), errors({ 200: ok }))).toEqual([
      "answer 204: is gone",
    ]);
    expect(between(errors({ 200: ok }), errors({ 200: ok, 202: ok }))).toEqual([
      "answer 202: is a new status for success",
    ]);
    expect(between(errors({ 200: ok }), errors({ 200: ok, 304: {} }))).toEqual([]);
    expect(between(errors({ 200: ok }), errors({ 200: { description: "" } }))).toEqual([
      "answer 200: `application/json` is gone",
    ]);
    const tagged = { ...ok, headers: { ETag: {} } };
    expect(between(errors({ 200: tagged }), errors({ 200: ok }))).toEqual([
      "answer 200: the header `ETag` is gone",
    ]);
    expect(between(errors({ 200: ok }), errors({ 200: tagged }))).toEqual([]);
  });
});

describe("errors", () => {
  it("may get codes for new cases", () => {
    expect(between(errors({ 409: error("a") }), errors({ 409: error("a", "b") }))).toEqual([]);
    expect(between(errors({}), errors({ 422: error("a") }))).toEqual([]);
  });

  it("keep their code and its status", () => {
    expect(between(errors({ 409: error("a", "b") }), errors({ 409: error("a") }))).toEqual([
      "the error `b` (409) is gone",
    ]);
    expect(between(errors({ 409: error("a") }), errors({}))).toEqual([
      "the error `a` (409) is gone",
    ]);
    expect(between(errors({ 409: error("a") }), errors({ 422: error("a") }))).toEqual([
      "the error `a` has status 422, was 409",
    ]);
    expect(
      between(errors({ 409: error("a") }), errors({ 409: error("a"), 422: error("a") })),
    ).toEqual(["the error `a` has status 409, 422, was 409"]);
  });

  it("keep the fields of their body", () => {
    const bare = { ...error("a"), ...json(object({ error: text })) };
    expect(between(errors({ 409: error("a") }), errors({ 409: bare }))).toEqual([
      "answer 409: `message` is gone",
    ]);
  });

  it("are all read from the descriptions that document.ts writes", () => {
    for (const group of [API_GROUP, PUB_GROUP]) {
      const built = buildDocument(group, { version: "0", publicAppUrl: "" });
      const { paths } = built as unknown as {
        paths: Record<string, Record<string, { responses: Json }>>;
      };
      for (const route of group.routes) {
        const path = route.path.replace(/:(\w+)/g, "{$1}");
        for (const { status, code } of route.errors ?? []) {
          const response = paths[path]?.[route.method]?.responses[status];
          expect(errorCodes(response), route.operationId).toContain(code);
        }
      }
    }
  });
});

describe("named schemas", () => {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const uses = (schema: Json) => ({ responses: { 200: json(schema), 202: json(schema) } });

  it("are followed, and a break in one is reported once", () => {
    const before = { Job: object({ by: text }), Unused: object({ a: text }) };
    const after = { Job: object({ by: object({ id: text }) }), Unused: object({}) };
    expect(findBreaks(doc(uses(ref("Job")), before), doc(uses(ref("Job")), after))).toEqual([
      "schema `Job` in answers: `by` has another type: `object`, was `string`",
    ]);
  });

  it("differ in a request and an answer", () => {
    const both = { ...uses(ref("Job")), requestBody: json(ref("Job")) };
    const before = { Job: object({ kind: oneOf("a") }) };
    const more = { Job: object({ kind: oneOf("a"), by: text }) };
    expect(findBreaks(doc(both, before), doc(both, more))).toEqual([
      "schema `Job` in requests: `by` is new and required",
    ]);
  });

  it("may be renamed or written out, and may contain themselves", () => {
    const tree = (name: string) => object({ children: { type: "array", items: ref(name) } }, []);
    const before = doc(uses(ref("Tree")), { Tree: tree("Tree") });
    expect(findBreaks(before, doc(uses(ref("Node")), { Node: tree("Node") }))).toEqual([]);
    expect(findBreaks(before, doc(uses(tree("Tree")), { Tree: tree("Tree") }))).toEqual([]);
    expect(findBreaks(before, doc(uses(object({}))))).toHaveLength(2);
  });
});

describe("keywords without a rule", () => {
  it("are a break when they change, except notes", () => {
    const a = { ...whole, multipleOf: 2 };
    expect(answers(a, a)).toEqual([]);
    expect(answers(a, whole)).toEqual(["answer 200: has another `multipleOf`"]);
    expect(answers(orNull(a), orNull(whole))).toEqual(["answer 200: has another `multipleOf`"]);
    expect(answers({ ...text, description: "a" }, { ...text, title: "b" })).toEqual([]);
  });
});

describe("breaking.md", () => {
  const breaks = ["`GET /api/a` is gone", "`GET /api/b` is gone"];

  it("names breaks as they are printed, with a decision", () => {
    const named = "# Title\n\nSome text.\n\n- D-220: `GET /api/a` is gone\n";
    expect(judge(breaks, named)).toEqual({ unnamed: [breaks[1]], stale: [], malformed: [] });
  });

  it("may not name what is no break, or name one twice", () => {
    const named = "- D-220: `GET /api/a` is gone\n- D-221: `GET /api/a` is gone\n- D-220: old\n";
    expect(judge(["`GET /api/a` is gone"], named).stale).toEqual(["`GET /api/a` is gone", "old"]);
  });

  it("refuses an entry without a decision, such as one pasted as printed", () => {
    const items = ["- D-???: `GET /api/a` is gone", "- `GET /api/a` is gone", "* D-220: x"];
    expect(parseNamedBreaks(items.join("\n"))).toEqual({ names: [], malformed: items });
  });
});
