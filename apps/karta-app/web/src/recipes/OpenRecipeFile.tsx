/** Opens a recipe that was saved as a file (D-257): somebody chooses a layer for each of its own. */
import type { Recipe } from "@karta/job-types/recipe";
import {
  layerMisfit,
  RECIPE_FILE_BYTES,
  type RecipeFile,
  type RecipeFileLayer,
  readRecipeFile,
  recipeFromFile,
} from "@karta/job-types/recipe-file";
import { useRef, useState } from "react";
import { LuFolderOpen } from "react-icons/lu";
import type { Layer } from "../api/types.ts";
import { Alert, Button, FormDialog, SelectField } from "../ui/index.tsx";
import type { RecipeLayers } from "./api.ts";
import { FAMILY_LABEL, type Manifests, shapeOf, toolOf } from "./draft.ts";
import { layerOptions } from "./layerOptions.ts";

/** Why the layer can't be used for it; null when it can. */
function misfit(wanted: RecipeFileLayer, layer: Layer): string | null {
  const shape = shapeOf(layer);
  return typeof shape === "string" ? shape : layerMisfit(wanted, shape);
}

/** Lower fits better: right in all, then other shapes, then fields missing, then the other kind. */
function rank(wanted: RecipeFileLayer, layer: Layer): number {
  if (layer.kind !== wanted.kind) return 3;
  if (misfit(wanted, layer)) return 2;
  const shape = shapeOf(layer);
  const family = typeof shape === "string" ? null : shape.geometryFamily;
  return wanted.geometryFamily === null || wanted.geometryFamily === family ? 0 : 1;
}

/** "Areas with the fields risk and depth". */
function about({ kind, geometryFamily, fields }: RecipeFileLayer): string {
  const what =
    kind === "raster"
      ? "A raster of values"
      : geometryFamily
        ? FAMILY_LABEL[geometryFamily]
        : "Features";
  if (fields.length === 0) return `${what}.`;
  const names = fields.map((field) => field.name).join(", ");
  return `${what} with the ${fields.length === 1 ? "field" : "fields"} ${names}.`;
}

export function OpenRecipeFile({
  available,
  replaces,
  onOpen,
}: {
  available: RecipeLayers;
  /** There are steps already. */
  replaces: boolean;
  onOpen: (title: string, recipe: Recipe) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [opened, setOpened] = useState<ReturnType<typeof readRecipeFile> | null>(null);
  const choose = () => input.current?.click();
  return (
    <>
      <Button onClick={choose}>
        <LuFolderOpen className="size-4" aria-hidden />
        Open a file
      </Button>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        aria-label="Recipe file"
        className="hidden"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          // The same file can be chosen again.
          event.target.value = "";
          // One byte more than it may have says that it is too large.
          if (file) setOpened(readRecipeFile(await file.slice(0, RECIPE_FILE_BYTES + 1).text()));
        }}
      />
      {opened?.problem && (
        <FormDialog
          open
          onOpenChange={(open) => !open && setOpened(null)}
          title="The file can't be opened"
          submitLabel="Choose another file"
          onSubmit={choose}
        >
          <p className="text-sm break-words text-neutral-700">{opened.problem}</p>
        </FormDialog>
      )}
      {opened?.file && (
        <ChooseLayers
          file={opened.file}
          available={available}
          replaces={replaces}
          onClose={() => setOpened(null)}
          onOpen={(recipe) => {
            onOpen(opened.file.title, recipe);
            setOpened(null);
          }}
        />
      )}
    </>
  );
}

function ChooseLayers({
  file,
  available: { layers, byId, manifests },
  replaces,
  onClose,
  onOpen,
}: {
  file: RecipeFile;
  available: RecipeLayers;
  replaces: boolean;
  onClose: () => void;
  onOpen: (recipe: Recipe) => void;
}) {
  // A layer of the same title that fits is most likely the one.
  const [chosen, setChosen] = useState(
    () =>
      new Map(
        file.layers.map((wanted) => [
          wanted.name,
          layers.find((layer) => layer.title === wanted.title && rank(wanted, layer) === 0)?.id ??
            "",
        ]),
      ),
  );
  const missing = file.tools.filter(({ name }) => !toolOf(manifests, name));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Choose the layers"
      description={
        <span className="break-words">
          For “{file.title}”.{replaces && " It takes the place of the steps you have."}
        </span>
      }
      submitLabel="Open the recipe"
      onSubmit={() => onOpen(recipeFromFile(file, chosen))}
    >
      {missing.length > 0 && (
        <Alert tone="warning">
          {missing.length === 1 ? "It needs a tool" : "It needs tools"} that can't be used here:{" "}
          {missing.map((tool) => tool.name).join(", ")}.
        </Alert>
      )}
      {file.layers.map((wanted) => {
        const value = chosen.get(wanted.name) ?? "";
        const layer = byId.get(value);
        return (
          <SelectField
            key={wanted.name}
            label={wanted.title}
            description={about(wanted)}
            value={value}
            placeholder="Choose a layer"
            options={layerOptions(
              [...layers].sort((a, b) => rank(wanted, a) - rank(wanted, b)),
              value,
              byId,
            )}
            error={layer ? (misfit(wanted, layer) ?? undefined) : undefined}
            onValueChange={(id) => setChosen(new Map(chosen).set(wanted.name, id))}
          />
        );
      })}
      <VersionNotes tools={file.tools} manifests={manifests} />
    </FormDialog>
  );
}

/** Another version of a tool can give another result. */
function VersionNotes({ tools, manifests }: { tools: RecipeFile["tools"]; manifests: Manifests }) {
  return tools.map(({ name, version }) => {
    const here = toolOf(manifests, name)?.version;
    return (
      here !== undefined &&
      here !== version && (
        <p key={name} className="text-xs break-words text-neutral-600">
          It was made with {name} {version}. Here it is {here}, which may give another result.
        </p>
      )
    );
  });
}
