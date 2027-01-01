// Writes src/generated/api.ts: the named schemas of the admin API's committed document
// (D-277). Run with `pnpm codegen` from the root, after `pnpm openapi`.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { compile } from "json-schema-to-typescript";

const source = new URL("../../server/openapi/admin.json", import.meta.url);
const target = new URL("../src/generated/api.ts", import.meta.url);
const banner =
  "// Generated from apps/karta-app/server/openapi/admin.json. Do not edit; run `pnpm codegen`.";

const { schemas } = JSON.parse(await readFile(source, "utf8")).components;

/** OpenAPI 3.1's JSON Schema, in the older words that the generator reads. */
function translate(schema) {
  const { prefixItems, minItems, maxItems, ...rest } = schema;
  // Nothing but a description: any value, where the generator would say an object.
  if (Object.keys(rest).every((key) => key === "description") && !prefixItems) {
    return { ...rest, tsType: "unknown" };
  }
  if (rest.$ref) rest.$ref = rest.$ref.replace("#/components/schemas/", "#/$defs/");
  for (const key of ["anyOf", "oneOf"]) if (rest[key]) rest[key] = rest[key].map(translate);
  for (const key of ["items", "additionalProperties"]) {
    if (rest[key] && typeof rest[key] === "object") rest[key] = translate(rest[key]);
  }
  if (rest.properties) rest.properties = translateAll(rest.properties);
  // A tuple keeps its length. Other limits are no types: twenty items would be twenty tuples.
  return prefixItems
    ? { ...rest, items: prefixItems.map(translate), additionalItems: false, minItems, maxItems }
    : rest;
}
const translateAll = (all) =>
  Object.fromEntries(Object.entries(all).map(([name, schema]) => [name, translate(schema)]));

const names = Object.keys(schemas);
const text = await compile(
  {
    description: "Every schema by its name.",
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, { $ref: `#/$defs/${name}` }])),
    required: names,
    $defs: translateAll(schemas),
  },
  "ApiSchemas",
  { bannerComment: banner, additionalProperties: false, style: { printWidth: 100 } },
);
await mkdir(new URL(".", target), { recursive: true });
await writeFile(target, text);
console.log(`Generated TypeScript types for ${names.length} schemas of the API.`);
