/** Saves the recipe of a made layer as a file (D-257). Loaded on demand. */
import type { Recipe } from "@karta/job-types/recipe";
import { recipeLayers } from "@karta/job-types/recipe";
import { writeRecipeFile } from "@karta/job-types/recipe-file";
import type { Layer } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, FormDialog, Spinner } from "../ui/index.tsx";
import { useRecipeLayers } from "./api.ts";
import { shapeOf } from "./draft.ts";

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Not at once: the browser may not have read it yet.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export default function SaveRecipeDialog({
  layer,
  recipe,
  onClose,
}: {
  layer: Layer;
  recipe: Recipe;
  onClose: () => void;
}) {
  const { byId, manifests, isLoading, error } = useRecipeLayers(layer.id);
  const sources = recipeLayers(recipe).map((id) => byId.get(id));
  const known = sources.every((source) => source !== undefined);

  function save() {
    const layers = new Map(
      [...byId].flatMap(([id, item]) => {
        const shape = shapeOf(item);
        return typeof shape === "string" ? [] : [[id, { title: item.title, shape }] as const];
      }),
    );
    const file = writeRecipeFile(layer.title, recipe, layers, manifests);
    download(`${layer.slug}.karta-recipe.json`, `${JSON.stringify(file, null, 2)}\n`);
    onClose();
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Save the recipe as a file"
      description={`Open it in this ${APP_NAME} or another one, and choose the layers to use there.`}
      submitLabel="Save file"
      submitDisabled={!known || isLoading}
      onSubmit={save}
    >
      {isLoading ? (
        <Spinner label="Loading layers" />
      ) : error ? (
        <Alert title="The layers could not be loaded">{error.message}</Alert>
      ) : known ? (
        <div className="space-y-2 text-sm text-neutral-700">
          <p>
            The data stays here. The file does tell the titles of the layers, the names of the
            fields it uses, and the values in its conditions and settings.
          </p>
          <p className="break-words text-neutral-600">
            Layers: {sources.map((source) => source?.title).join(", ")}
          </p>
        </div>
      ) : (
        <Alert tone="info">
          Only someone who may export every layer it is made from can save the recipe.
        </Alert>
      )}
    </FormDialog>
  );
}
