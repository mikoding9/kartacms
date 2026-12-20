// Generates one TypeScript file per job schema into src/generated/,
// plus src/index.ts re-exporting them. Run with `pnpm codegen` from the root.
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFromFile } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));
const schemaDir = join(here, "../../jobs");
const outDir = join(here, "../src/generated");
const banner = "// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.";

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const schemas = (await readdir(schemaDir)).filter((f) => f.endsWith(".schema.json")).sort();
const modules = [];
for (const file of schemas) {
  const name = basename(file, ".schema.json");
  const ts = await compileFromFile(join(schemaDir, file), {
    bannerComment: banner,
    additionalProperties: false,
    cwd: schemaDir,
    format: true,
    style: { printWidth: 100, singleQuote: false, semi: true, trailingComma: "all" },
  });
  await writeFile(join(outDir, `${name}.ts`), ts);
  modules.push(name);
}

const index = `${banner}\n${modules.map((m) => `export type * from "./generated/${m}.ts";`).join("\n")}\n`;
await writeFile(join(here, "../src/index.ts"), index);
console.log(`Generated TypeScript types for ${modules.length} schema(s).`);
