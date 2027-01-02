// Generates one TypeScript file per job schema into src/generated/,
// plus src/index.ts re-exporting them. Run with `pnpm codegen` from the root.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFromFile } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));
// Job payloads (rule 9) and the row-rule language (D-084).
const schemaDirs = ["jobs", "rules"].map((d) => join(here, "../..", d));
const outDir = join(here, "../src/generated");
const banner = "// Generated from packages/schemas. Do not edit; run `pnpm codegen`.";

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const modules = [];
for (const schemaDir of schemaDirs) {
  const schemas = (await readdir(schemaDir)).filter((f) => f.endsWith(".schema.json")).sort();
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
}

modules.sort();
const index = `${banner}\n${modules.map((m) => `export type * from "./generated/${m}.ts";`).join("\n")}\n`;
await writeFile(join(here, "../src/index.ts"), index);

// How each task runs, as data: the type is beside it in src/tasks.ts.
const tasks = JSON.parse(await readFile(join(here, "../../jobs/tasks.json"), "utf8"));
await writeFile(
  join(outDir, "tasks.ts"),
  `${banner}\n\nexport const TASK_DATA = ${JSON.stringify(tasks, null, 2)} as const;\n`,
);
console.log(`Generated TypeScript types for ${modules.length} schema(s).`);
