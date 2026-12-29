/**
 * Finds what would break a client between two versions of an OpenAPI document
 * (D-220). The promise it checks is docs/api-stability.md: in an answer, new
 * fields, enum values and error codes are fine; in a request, whatever was
 * accepted stays accepted.
 *
 * Reads the documents that document.ts writes, and treats a keyword it doesn't
 * know as a break when it changes. Imports nothing, so that CI runs it with
 * plain Node (cli/api-guard.ts).
 *
 * Two promised parts are not in those documents, and tests guard them instead:
 * webhook messages (webhooks/triggers.integration.test.ts pins each exactly),
 * and /ogc (its own tests, and the OGC conformance suites in CI).
 */

type Json = Record<string, unknown>;
/** Whether the client reads the value or sends it: what is a break differs. */
type Direction = "answer" | "request";

export interface OpenApiDocument {
  servers?: { url: string }[];
  paths: Record<string, Record<string, Json>>;
  components?: { schemas?: Record<string, Json> };
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

const asArray = (value: unknown) => (Array.isArray(value) ? value : []) as unknown[];
const asObject = (value: unknown) =>
  (value !== null && typeof value === "object" ? value : {}) as Json;

/** Whether an operation is promised. Up to v0.8.1 the mark was `x-internal-use: true`. */
export const isStable = (operation: Json) =>
  !["internal", "experimental"].includes(String(operation["x-stability-level"])) &&
  operation["x-internal-use"] !== true;

/** Operations as "GET /api/layers/{id}", the way people write them. */
export function operationsOf(doc: OpenApiDocument): { name: string; operation: Json }[] {
  const prefix = doc.servers?.[0]?.url ?? "";
  return Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => HTTP_METHODS.has(method))
      .map(([method, operation]) => ({
        name: `${method.toUpperCase()} ${prefix}${path}`,
        operation,
      })),
  );
}

/** A path parameter's name is not part of a request. */
const byShape = (name: string) => name.replace(/\{[^}]*\}/g, "{}");

/** The codes that document.ts writes into an error's description, one paragraph each. */
export const errorCodes = (response: unknown): string[] =>
  String(asObject(response).description ?? "")
    .split("\n\n")
    .flatMap((line) => /^`([a-z0-9_]+)`: /i.exec(line)?.[1] ?? []);

// ---------------------------------------------------------------- schemas

/** Say nothing about which values are valid. */
const ANNOTATIONS = new Set([
  "title",
  "description",
  "default",
  "example",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$comment",
]);
/** Compared below, each in its own way. */
const HANDLED = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "anyOf",
  "oneOf",
  "format",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "items",
  "prefixItems",
]);
/** Limits: a request may not get a tighter one; in an answer they promise nothing. */
const LOWER = ["minLength", "minimum", "exclusiveMinimum", "minItems", "minProperties"];
const UPPER = ["maxLength", "maximum", "exclusiveMaximum", "maxItems", "maxProperties"];
const LIMITS = new Set([...LOWER, ...UPPER, "pattern"]);

/**
 * What a parameter or field is when left out: `default`, or else "50 by default"
 * in its description, which is how most of ours say it.
 */
function defaultOf(...described: unknown[]): string | undefined {
  const found = described.map(asObject).find((d) => d.default !== undefined);
  if (found) {
    return typeof found.default === "string" ? found.default : JSON.stringify(found.default);
  }
  return described
    .map((d) => /(?:`([^`]+)`|\b(\d+)) by default/i.exec(String(asObject(d).description ?? "")))
    .map((match) => match?.[1] ?? match?.[2])
    .find((value) => value !== undefined);
}

/**
 * A default that is changed, or no longer named. One that is new breaks nothing:
 * the documents left open what it was.
 */
function defaultBreaks(before: unknown[], after: unknown[]): string[] {
  const was = defaultOf(...before);
  const is = defaultOf(...after);
  if (was === undefined || was === is) return [];
  return [
    is === undefined
      ? `no longer has the default ${show(was)}`
      : `has another default: ${show(is)}, was ${show(was)}`,
  ];
}

/** One alternative of a schema: a single type, or `any`. */
interface Variant {
  kind: string;
  schema: Json;
}

const typeOfValue = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

const show = (value: unknown) => `\`${typeof value === "string" ? value : JSON.stringify(value)}\``;

const unique = <T>(values: T[]) => [...new Set(values)];

const refName = (schema: unknown) => {
  const ref = asObject(schema).$ref;
  return typeof ref === "string" ? ref.replace("#/components/schemas/", "") : undefined;
};

/** Where in the API a schema is, for people: "`GET /api/jobs` answer 200", "jobs[].id". */
interface Place {
  where: string;
  path: string;
}

const inside = (at: Place, step: string): Place => ({
  where: at.where,
  path: step.startsWith("[") || at.path === "" ? at.path + step : `${at.path}.${step}`,
});

const line = (at: Place, what: string) =>
  at.path === "" ? `${at.where}: ${what}` : `${at.where}: \`${at.path}\` ${what}`;

class SchemaComparison {
  /** Named schemas can contain themselves, and are in many answers: compared once. */
  private readonly done = new Map<string, string[]>();
  private readonly open = new Set<string>();

  private readonly before: OpenApiDocument;
  private readonly after: OpenApiDocument;

  constructor(before: OpenApiDocument, after: OpenApiDocument) {
    this.before = before;
    this.after = after;
  }

  /** A schema that both versions name alike is reported under its name, not at each use. */
  compare(oldSchema: unknown, newSchema: unknown, direction: Direction, at: Place): string[] {
    const oldName = refName(oldSchema);
    const newName = refName(newSchema);
    if (oldName === undefined && newName === undefined) {
      return this.compareVariants(oldSchema, newSchema, direction, at);
    }
    const pair = JSON.stringify([oldName ?? oldSchema, newName ?? newSchema, direction]);
    if (this.open.has(pair)) return [];
    const shared = oldName === newName;
    const known = shared ? this.done.get(pair) : undefined;
    if (known) return known;
    this.open.add(pair);
    const place = shared ? { where: `schema \`${oldName}\` in ${direction}s`, path: "" } : at;
    const breaks = this.compareVariants(oldSchema, newSchema, direction, place);
    this.open.delete(pair);
    if (shared) this.done.set(pair, breaks);
    return breaks;
  }

  private resolve(schema: unknown, doc: OpenApiDocument): Json {
    let found = schema;
    for (let name = refName(found); name !== undefined; name = refName(found)) {
      const target: unknown = doc.components?.schemas?.[name];
      if (target === undefined) throw new Error(`The document has no schema ${name}.`);
      found = target;
    }
    return asObject(found);
  }

  /** The alternatives of a schema: `anyOf`, `oneOf`, a list of types, or itself. */
  private variants(schema: unknown, doc: OpenApiDocument): Variant[] {
    const own = this.resolve(schema, doc);
    const either = own.anyOf ?? own.oneOf;
    if (Array.isArray(either)) return either.flatMap((s) => this.variants(s, doc));
    if (Array.isArray(own.type)) {
      return own.type.map((type) => ({ kind: String(type), schema: { ...own, type } }));
    }
    if (typeof own.type === "string") return [{ kind: own.type, schema: own }];
    const values = valuesOf(own);
    if (values) {
      return unique(values.map(typeOfValue)).map((kind) => ({
        kind,
        schema: { ...own, enum: values.filter((v) => typeOfValue(v) === kind) },
      }));
    }
    return [{ kind: "any", schema: own }];
  }

  private compareVariants(
    oldSchema: unknown,
    newSchema: unknown,
    direction: Direction,
    at: Place,
  ): string[] {
    const before = this.variants(oldSchema, this.before);
    const after = this.variants(newSchema, this.after);
    const oldKinds = unique(before.map((v) => v.kind));
    const newKinds = unique(after.map((v) => v.kind));

    // What one side may hold, the other must know: the reader's side is the wider one.
    const covers = (wide: string[], kind: string) =>
      wide.includes("any") ||
      wide.includes(kind) ||
      (kind === "integer" && wide.includes("number"));
    const lost = oldKinds.filter((k) => !covers(newKinds, k));
    const typesDiffer =
      direction === "request"
        ? lost.length > 0
        : newKinds.some((k) => !covers(oldKinds, k)) ||
          // number to integer, and never null any more, are fine for a reader.
          lost.some(
            (k) => k !== "null" && k !== "any" && !(k === "number" && newKinds.includes("integer")),
          );
    if (typesDiffer) {
      const list = (kinds: string[]) => kinds.map(show).join(" or ");
      return [line(at, `has another type: ${list(newKinds)}, was ${list(oldKinds)}`)];
    }

    const breaks = this.compareUnknown(oldSchema, newSchema, at);
    for (const kind of oldKinds) {
      const olds = before.filter((v) => v.kind === kind).map((v) => v.schema);
      let news = after.filter((v) => v.kind === kind).map((v) => v.schema);
      if (news.length === 0 && (kind === "integer" || kind === "number")) {
        const other = kind === "integer" ? "number" : "integer";
        news = after.filter((v) => v.kind === other).map((v) => v.schema);
      }
      if (news.length === 0) continue;
      if (kind === "object" || kind === "array") {
        breaks.push(...this.compareForms(olds, news, direction, at));
      } else {
        breaks.push(...compareScalars(olds, news, kind, direction, at));
      }
    }
    return breaks;
  }

  /** A keyword this file has no rule for: any change is a break, until someone adds the rule. */
  private compareUnknown(oldSchema: unknown, newSchema: unknown, at: Place): string[] {
    const before = this.unknownKeywords(oldSchema, this.before);
    const after = this.unknownKeywords(newSchema, this.after);
    return unique([...before, ...after].map(([key]) => key))
      .filter((key) => {
        const values = (found: [string, string][]) =>
          found.filter(([k]) => k === key).map(([, value]) => value);
        return values(before).sort().join() !== values(after).sort().join();
      })
      .map((key) => line(at, `has another \`${key}\``));
  }

  /** Of the schema and its alternatives, but not of its fields: those are compared by themselves. */
  private unknownKeywords(schema: unknown, doc: OpenApiDocument): [string, string][] {
    const own = this.resolve(schema, doc);
    const known = (k: string) =>
      HANDLED.has(k) || ANNOTATIONS.has(k) || LIMITS.has(k) || k.startsWith("x-");
    return [
      ...Object.entries(own)
        .filter(([key]) => !known(key))
        .map(([key, value]): [string, string] => [key, JSON.stringify(value)]),
      ...asArray(own.anyOf ?? own.oneOf).flatMap((s) => this.unknownKeywords(s, doc)),
    ];
  }

  /** Objects or arrays, of which each side can have several forms (a union). */
  private compareForms(olds: Json[], news: Json[], direction: Direction, at: Place): string[] {
    const compareOne = (before: Json, after: Json, place: Place) =>
      before.type === "array"
        ? this.compareArrays(before, after, direction, place)
        : this.compareObjects(before, after, direction, place);
    if (olds.length === 1 && news.length === 1) {
      return compareOne(olds[0] as Json, news[0] as Json, at);
    }

    // `{ type: "bar", … } | { type: "line", … }`: the forms go by that field's value.
    const tag = this.tagOf(olds, news);
    if (tag !== undefined) {
      const valueIn = (form: Json, doc: OpenApiDocument) => this.constOf(form, tag, doc);
      return olds.flatMap((before) => {
        const value = valueIn(before, this.before);
        const after = news.find((form) => valueIn(form, this.after) === value);
        if (!after) return [line(inside(at, tag), `is no longer ${show(value)}`)];
        return compareOne(before, after, inside(at, `[${tag}=${value}]`));
      });
      // A new form is a new value of the tag: fine, like any new enum value.
    }

    const closest = (candidates: string[][]) =>
      candidates.reduce((best, next) => (next.length < best.length ? next : best));
    const breaks = olds.flatMap((before) => closest(news.map((n) => compareOne(before, n, at))));
    if (direction === "answer") {
      breaks.push(...news.flatMap((n) => closest(olds.map((before) => compareOne(before, n, at)))));
    }
    return breaks;
  }

  /** The value a form's field always has. */
  private constOf(form: Json, field: string, doc: OpenApiDocument): string | undefined {
    const values = valuesOf(this.resolve(asObject(form.properties)[field], doc));
    return values?.length === 1 ? String(values[0]) : undefined;
  }

  private tagOf(olds: Json[], news: Json[]): string | undefined {
    const tells = (forms: Json[], field: string, doc: OpenApiDocument) => {
      const values = forms.map((form) => this.constOf(form, field, doc));
      return !values.includes(undefined) && new Set(values).size === forms.length;
    };
    return Object.keys(asObject(olds[0]?.properties)).find(
      (field) => tells(olds, field, this.before) && tells(news, field, this.after),
    );
  }

  private compareArrays(before: Json, after: Json, direction: Direction, at: Place): string[] {
    const oldPlaces = asArray(before.prefixItems);
    const newPlaces = asArray(after.prefixItems);
    if (oldPlaces.length !== newPlaces.length) {
      const length = (n: number) => (n === 0 ? "any length" : String(n));
      return [
        line(
          at,
          `has another length: ${length(newPlaces.length)}, was ${length(oldPlaces.length)}`,
        ),
      ];
    }
    return [
      ...tighterLimits(before, after, direction, at),
      ...oldPlaces.flatMap((item, i) =>
        this.compare(item, newPlaces[i], direction, inside(at, `[${i}]`)),
      ),
      ...(before.items === undefined && after.items === undefined
        ? []
        : this.compare(before.items ?? {}, after.items ?? {}, direction, inside(at, "[]"))),
    ];
  }

  private compareObjects(before: Json, after: Json, direction: Direction, at: Place): string[] {
    const breaks = tighterLimits(before, after, direction, at);
    const oldFields = asObject(before.properties);
    const newFields = asObject(after.properties);
    const oldRequired = new Set(asArray(before.required) as string[]);
    const newRequired = new Set(asArray(after.required) as string[]);
    const known = (fields: Json, required: Set<string>) =>
      unique([...Object.keys(fields), ...required]);
    const inNew = new Set(known(newFields, newRequired));

    for (const name of known(oldFields, oldRequired)) {
      const field = inside(at, name);
      if (!inNew.has(name)) {
        breaks.push(line(field, "is gone"));
        continue;
      }
      if (direction === "answer" && oldRequired.has(name) && !newRequired.has(name)) {
        breaks.push(line(field, "can be missing now"));
      }
      if (direction === "request" && !oldRequired.has(name) && newRequired.has(name)) {
        breaks.push(line(field, "is required now"));
      }
      if (direction === "request" && !newRequired.has(name)) {
        breaks.push(
          ...defaultBreaks([oldFields[name]], [newFields[name]]).map((what) => line(field, what)),
        );
      }
      breaks.push(
        ...this.compare(
          oldFields[name] ?? before.additionalProperties ?? {},
          newFields[name] ?? after.additionalProperties ?? {},
          direction,
          field,
        ),
      );
    }
    if (direction === "request") {
      const inOld = new Set(known(oldFields, oldRequired));
      for (const name of newRequired) {
        if (!inOld.has(name)) breaks.push(line(inside(at, name), "is new and required"));
      }
    }

    // Any other field: `additionalProperties`, a schema for an object used as a table.
    const oldOthers = before.additionalProperties;
    const newOthers = after.additionalProperties;
    const isTable = (others: unknown) => others !== null && typeof others === "object";
    if (isTable(oldOthers)) {
      if (isTable(newOthers)) {
        breaks.push(...this.compare(oldOthers, newOthers, direction, inside(at, "[any key]")));
        breaks.push(
          ...this.compare(
            before.propertyNames ?? { type: "string" },
            after.propertyNames ?? { type: "string" },
            direction,
            inside(at, "[key]"),
          ),
        );
      } else if (newOthers !== true) {
        breaks.push(line(at, "no longer has free keys"));
      }
    } else if (direction === "request" && newOthers === false && oldOthers !== false) {
      breaks.push(line(at, "refuses unknown fields now"));
    } else if (direction === "request" && oldOthers !== false && isTable(newOthers)) {
      breaks.push(line(at, "takes unknown fields of one type only now"));
    }
    return breaks;
  }
}

/** The values a schema is limited to, or undefined. */
function valuesOf(schema: Json): unknown[] | undefined {
  if (Array.isArray(schema.enum)) return schema.enum;
  if ("const" in schema) return [schema.const];
  return schema.type === "boolean" ? [true, false] : undefined;
}

/** In a request: limits that refuse what was accepted. */
function tighterLimits(before: Json, after: Json, direction: Direction, at: Place): string[] {
  if (direction === "answer") return [];
  const tighter = (key: string, sign: 1 | -1) => {
    const now = after[key];
    const was = before[key];
    return typeof now === "number" && (typeof was !== "number" || (now - was) * sign > 0);
  };
  const breaks = [
    ...LOWER.filter((key) => tighter(key, 1)),
    ...UPPER.filter((key) => tighter(key, -1)),
  ].map((key) => line(at, `has a tighter \`${key}\`: ${after[key]}, was ${before[key] ?? "none"}`));
  if (after.pattern !== undefined && after.pattern !== before.pattern) {
    breaks.push(line(at, "has another `pattern`"));
  }
  return breaks;
}

/** Values of one simple type; a union can list several, such as an enum or any text. */
function compareScalars(
  olds: Json[],
  news: Json[],
  kind: string,
  direction: Direction,
  at: Place,
): string[] {
  const listed = (schemas: Json[]) => new Set(schemas.flatMap((s) => valuesOf(s) ?? []));
  const free = (schemas: Json[]) => schemas.filter((s) => valuesOf(s) === undefined);
  const oldFree = free(olds);
  const newFree = free(news);
  const breaks: string[] = [];

  // A value that is gone leaves a script waiting for it: a break in answers too (D-220).
  if (newFree.length === 0) {
    const now = listed(news);
    for (const value of listed(olds)) {
      if (now.has(value)) continue;
      breaks.push(
        line(
          at,
          direction === "answer" ? `is no longer ${show(value)}` : `refuses ${show(value)} now`,
        ),
      );
    }
    if (oldFree.length > 0 && direction === "request") {
      breaks.push(line(at, `takes only listed values now, was any \`${kind}\``));
    }
  }
  if (oldFree.length === 0 || newFree.length === 0) return breaks;

  // The writer's formats must be among those the reader knew.
  const formats = (schemas: Json[]) => unique(schemas.map((s) => s.format as string | undefined));
  const [wide, narrow] =
    direction === "answer"
      ? [formats(oldFree), formats(newFree)]
      : [formats(newFree), formats(oldFree)];
  if (!wide.includes(undefined) && narrow.some((f) => !wide.includes(f))) {
    const list = (schemas: Json[]) =>
      formats(schemas)
        .map((f) => (f === undefined ? "none" : show(f)))
        .join(" or ");
    breaks.push(line(at, `has another format: ${list(newFree)}, was ${list(oldFree)}`));
  }
  const limits = oldFree.map((before) =>
    newFree
      .map((after) => tighterLimits(before, after, direction, at))
      .reduce((best, next) => (next.length < best.length ? next : best)),
  );
  return [...breaks, ...limits.flat()];
}

// ------------------------------------------------------------- operations

/** Every break between two versions of a document, one line each, sorted. */
export function findBreaks(before: OpenApiDocument, after: OpenApiDocument): string[] {
  const schemas = new SchemaComparison(before, after);
  const newOnes = new Map(operationsOf(after).map((o) => [byShape(o.name), o]));
  const breaks = operationsOf(before)
    .filter(({ operation }) => isStable(operation))
    .flatMap(({ name, operation }) => {
      const now = newOnes.get(byShape(name))?.operation;
      if (!now) return [`\`${name}\` is gone`];
      if (!isStable(now)) {
        const level = now["x-stability-level"] === "experimental" ? "experimental" : "internal";
        return [`\`${name}\` is ${level} now`];
      }
      return compareOperations(`\`${name}\``, operation, now, schemas);
    });
  return unique(breaks).sort();
}

function compareOperations(
  name: string,
  before: Json,
  after: Json,
  schemas: SchemaComparison,
): string[] {
  return [
    ...(before.operationId === after.operationId
      ? []
      : [
          `${name}: its operationId is ${show(after.operationId)}, was ${show(before.operationId)}`,
        ]),
    ...compareSecurity(name, before, after),
    ...compareParameters(name, before, after, schemas),
    ...compareBodies(name, asObject(before.requestBody), asObject(after.requestBody), schemas),
    ...compareAnswers(name, asObject(before.responses), asObject(after.responses), schemas),
    ...compareErrors(name, asObject(before.responses), asObject(after.responses)),
  ];
}

/** Each entry is one way to sign in; a script uses one of them. No entry: open to all. */
function compareSecurity(name: string, before: Json, after: Json): string[] {
  const ways = (operation: Json) => {
    const all = asArray(operation.security).map((s) => Object.keys(asObject(s)).sort().join("+"));
    return new Set(all.length > 0 ? all : [""]);
  };
  const now = ways(after);
  if (now.has("")) return [];
  return [...ways(before)]
    .filter((way) => !now.has(way))
    .map((way) =>
      way === "" ? `${name}: needs signing in now` : `${name}: no longer takes ${show(way)}`,
    );
}

/** Path parameters are compared by the path's shape alone. */
function compareParameters(
  name: string,
  before: Json,
  after: Json,
  schemas: SchemaComparison,
): string[] {
  const listed = (operation: Json) =>
    new Map(
      asArray(operation.parameters)
        .map(asObject)
        .filter((p) => p.in !== "path")
        .map((p) => [`${name} ${p.in} parameter \`${p.name}\``, p]),
    );
  const oldOnes = listed(before);
  const newOnes = listed(after);
  return [
    ...[...oldOnes].flatMap(([where, was]) => {
      const now = newOnes.get(where);
      if (!now) return [`${where}: is gone`];
      return [
        ...(now.required
          ? was.required
            ? []
            : [`${where}: is required now`]
          : defaultBreaks([was.schema, was], [now.schema, now]).map((what) => `${where}: ${what}`)),
        ...schemas.compare(was.schema, now.schema, "request", { where, path: "" }),
      ];
    }),
    ...[...newOnes]
      .filter(([where, now]) => now.required && !oldOnes.has(where))
      .map(([where]) => `${where}: is new and required`),
  ];
}

function compareBodies(
  name: string,
  before: Json,
  after: Json,
  schemas: SchemaComparison,
): string[] {
  const where = `${name} body`;
  if (before.content === undefined) return after.required ? [`${where}: is new and required`] : [];
  if (after.content === undefined) return [`${where}: is gone`];
  return [
    ...(after.required && !before.required ? [`${where}: is required now`] : []),
    ...compareContent(where, before, after, "request", schemas),
  ];
}

function compareContent(
  where: string,
  before: Json,
  after: Json,
  direction: Direction,
  schemas: SchemaComparison,
): string[] {
  const now = asObject(after.content);
  return Object.entries(asObject(before.content)).flatMap(([type, media]) => {
    if (!(type in now)) return [`${where}: ${show(type)} is gone`];
    const schemaOf = (m: unknown) => asObject(m).schema ?? {};
    return schemas.compare(schemaOf(media), schemaOf(now[type]), direction, { where, path: "" });
  });
}

const isError = (status: string) => /^[45]/.test(status);

function compareAnswers(
  name: string,
  before: Json,
  after: Json,
  schemas: SchemaComparison,
): string[] {
  const breaks = Object.entries(before).flatMap(([status, was]) => {
    const where = `${name} answer ${status}`;
    // An error status that is gone shows as its codes.
    if (!(status in after)) return isError(status) ? [] : [`${where}: is gone`];
    const now = asObject(after[status]);
    const headers = Object.keys(asObject(asObject(was).headers));
    return [
      ...headers
        .filter((header) => !(header in asObject(now.headers)))
        .map((header) => `${where}: the header \`${header}\` is gone`),
      ...compareContent(where, asObject(was), now, "answer", schemas),
    ];
  });
  // 304 answers only those who asked for it, with `If-None-Match`.
  const added = Object.keys(after).filter((s) => !(s in before) && !isError(s) && s !== "304");
  return [...breaks, ...added.map((s) => `${name} answer ${s}: is a new status for success`)];
}

function compareErrors(name: string, before: Json, after: Json): string[] {
  const statuses = (responses: Json) => {
    const found = new Map<string, string[]>();
    for (const [status, response] of Object.entries(responses)) {
      for (const code of errorCodes(response)) {
        found.set(code, [...(found.get(code) ?? []), status]);
      }
    }
    return found;
  };
  const now = statuses(after);
  return [...statuses(before)].flatMap(([code, was]) => {
    const is = now.get(code);
    if (!is) return [`${name}: the error \`${code}\` (${was.join(", ")}) is gone`];
    if (is.join() === was.join()) return [];
    return [`${name}: the error \`${code}\` has status ${is.join(", ")}, was ${was.join(", ")}`];
  });
}

// ------------------------------------------------------------ breaking.md

export interface NamedBreaks {
  /** The breaks named, without their decision. */
  names: string[];
  /** Entries that are not written as they must be. */
  malformed: string[];
}

/** An entry is a list item, `- D-220: <the break as the check prints it>`; the rest is for people. */
export function parseNamedBreaks(markdown: string): NamedBreaks {
  const items = markdown
    .split(/\r?\n/)
    .filter((l) => /^\s*[-*+]\s/.test(l))
    .map((l) => l.trimEnd());
  const parsed = items.map((item) => /^- D-\d{3,}: (.+)$/.exec(item)?.[1]);
  return {
    names: parsed.filter((name) => name !== undefined),
    malformed: items.filter((_, i) => parsed[i] === undefined),
  };
}

export interface Verdict {
  /** Breaks that nobody named. */
  unnamed: string[];
  /** Named, but not a break (any more), or named twice. */
  stale: string[];
  malformed: string[];
}

export function judge(breaks: string[], markdown: string): Verdict {
  const { names, malformed } = parseNamedBreaks(markdown);
  return {
    unnamed: breaks.filter((b) => !names.includes(b)),
    stale: names.filter((name, i) => !breaks.includes(name) || names.indexOf(name) !== i),
    malformed,
  };
}
