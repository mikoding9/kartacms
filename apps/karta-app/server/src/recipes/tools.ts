/**
 * The custom tools that the operator installed (D-255, experimental), as the worker found
 * them. Read only: karta-app never calls a tool, and never gives out its address.
 */
import type { ToolManifest } from "@karta/job-types/tool";
import { manifestProblems } from "@karta/job-types/tool-manifest";
import { asc, inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";

type ToolRow = typeof schema.tools.$inferSelect;

/** An installed tool. Everything but `name`, `state` and `seenAt` is what the tool says itself. */
export interface ToolJson {
  name: string;
  title: string;
  description: string | null;
  version: string | null;
  image: string | null;
  state: ToolRow["state"];
  message: string | null;
  seenAt: Date | null;
  manifest: ToolManifest | null;
}

/** The stored manifest, unless this version of Karta can't read it. */
const manifestOf = ({ manifest }: ToolRow): ToolManifest | null =>
  manifest !== null && manifestProblems(manifest).length === 0 ? manifest : null;

export async function listTools(tx: DbOrTx): Promise<ToolJson[]> {
  const rows = await tx.select().from(schema.tools).orderBy(asc(schema.tools.name));
  return rows.map((row) => {
    const manifest = manifestOf(row);
    return {
      name: row.name,
      title: manifest?.title ?? row.name,
      description: manifest?.description ?? null,
      version: manifest?.version ?? null,
      image: manifest?.image ?? null,
      state: row.state === "ok" && manifest === null ? "invalid" : row.state,
      message: row.message,
      seenAt: row.seenAt,
      manifest,
    };
  });
}

export interface InstalledTools {
  /** For `checkRecipe`: a text says why the tool can't be used. */
  usable: Map<string, ToolManifest | string>;
  hashes: Map<string, string | null>;
}

/** The names of the custom tools that a recipe uses. Works on an unchecked one too. */
export function toolNames(recipe: unknown): string[] {
  const steps = (recipe as { steps?: unknown } | null | undefined)?.steps;
  if (!Array.isArray(steps)) return [];
  const names = steps.flatMap((step: { tool?: unknown; name?: unknown } | null) =>
    step?.tool === "custom" && typeof step.name === "string" ? [step.name] : [],
  );
  return [...new Set(names)];
}

/** Those of the recipe's tools that are installed. */
export async function installedTools(tx: DbOrTx, recipe: unknown): Promise<InstalledTools> {
  const names = toolNames(recipe).slice(0, 100);
  const rows =
    names.length === 0
      ? []
      : await tx.select().from(schema.tools).where(inArray(schema.tools.name, names));
  return {
    usable: new Map(
      rows.map((row) => {
        // One that doesn't answer now may be back before the run, which asks it again.
        const manifest = row.state === "invalid" ? null : manifestOf(row);
        return [row.name, manifest ?? "This tool can't be used now. Ask an admin to look at it."];
      }),
    ),
    hashes: new Map(rows.map((row) => [row.name, row.manifestHash])),
  };
}
