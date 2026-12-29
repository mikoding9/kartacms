/** What a recipe makes (D-253), beside the editor: in words, its geometry and its fields. */
import type { RecipeShape } from "@karta/job-types/recipe";
import { attributeKind } from "@karta/job-types/row-rule";
import type { LayerAttribute } from "../api/types.ts";
import { KIND_TEXT } from "../layers/fieldText.ts";
import { Card } from "../layers/shared.tsx";
import { Badge, Spinner } from "../ui/index.tsx";
import { FAMILY_LABEL } from "./draft.ts";

export function RecipeResult({
  sentence,
  shape,
  sourceFields,
  fieldTitles,
  checking,
}: {
  /** Null while something is missing. */
  sentence: string | null;
  shape: RecipeShape;
  /** The source's own: the others are marked as new. */
  sourceFields: readonly LayerAttribute[];
  /** What new fields mean, where a step can say it. */
  fieldTitles: ReadonlyMap<string, string | undefined>;
  checking: boolean;
}) {
  const own = new Set(sourceFields.map((field) => field.name));
  return (
    <Card title="What you get">
      <div className="space-y-4 text-sm">
        <p aria-live="polite" data-testid="recipe-words" className="break-words text-neutral-900">
          {sentence ? (
            `${sentence}.`
          ) : (
            <span className="text-neutral-600">Fill in the steps to see the recipe in words.</span>
          )}
        </p>
        {shape.kind === "raster" && <p className="text-neutral-700">Still a raster</p>}
        {shape.geometryFamily && (
          <p className="text-neutral-700">
            {FAMILY_LABEL[shape.geometryFamily]}, {shape.fields.length}{" "}
            {shape.fields.length === 1 ? "field" : "fields"}
          </p>
        )}
        {shape.fields.length > 0 && (
          <ul
            aria-label="Fields of the new layer"
            className="max-h-72 divide-y divide-neutral-100 overflow-y-auto rounded-md border border-neutral-200"
          >
            {shape.fields.map((field) => (
              <li key={field.name} className="flex items-baseline gap-2 px-3 py-1.5">
                <span className="min-w-0 flex-1">
                  <span className="font-mono text-xs break-words text-neutral-900">
                    {field.name}
                  </span>
                  {!own.has(field.name) && fieldTitles.get(field.name) && (
                    <span className="block text-xs break-words text-neutral-600">
                      {fieldTitles.get(field.name)}
                    </span>
                  )}
                </span>
                {!own.has(field.name) && <Badge tone="green">New</Badge>}
                <span className="text-xs text-neutral-500">
                  {KIND_TEXT[attributeKind(field.type)]}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p role="status" className="flex items-center gap-2 text-xs text-neutral-500 empty:hidden">
          {checking && (
            <>
              <Spinner className="size-3.5 text-neutral-400" /> Checking…
            </>
          )}
        </p>
      </div>
    </Card>
  );
}
