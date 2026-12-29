/** /layers/:id/recipe (D-253): changes how a made layer is made, and makes it again. */
import { geometryFamily } from "@karta/job-types/recipe";
import { useMemo, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { type ApiError, api, NO_DATA } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { layerMessage } from "../layers/messages.ts";
import { scheduleKey } from "../layers/schedule.ts";
import { Card } from "../layers/shared.tsx";
import { Alert, Button, ButtonLink, EmptyState, PageHeader, Spinner } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { type LayerRecipe, recipeKey, useRecipeLayers } from "./api.ts";
import { draftOf, FAMILY_LABEL } from "./draft.ts";
import { FollowField } from "./FollowField.tsx";
import { RecipeEditor } from "./RecipeEditor.tsx";
import { RecipeResult } from "./RecipeResult.tsx";
import { useRecipeForm } from "./useRecipeForm.ts";

export function EditRecipePage({ id }: { id: string }) {
  const layer = useSWR<{ layer: Layer }, ApiError>(`/api/layers/${encodeURIComponent(id)}`);
  // Read once: what is typed isn't replaced by what the server says meanwhile.
  const recipe = useSWR<LayerRecipe, ApiError>(recipeKey(id), { revalidateOnFocus: false });
  const available = useRecipeLayers(id);
  if (layer.isLoading || recipe.isLoading || available.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading the recipe" />
      </div>
    );
  }
  const error = layer.error ?? recipe.error ?? available.error;
  if (error?.status === 404) {
    return (
      <EmptyState
        title="Recipe not found"
        action={
          <Link href={`/layers/${id}`} className="text-sm text-link hover:underline">
            Back to the layer
          </Link>
        }
      >
        This layer isn't made from other layers any more, or the link is wrong.
      </EmptyState>
    );
  }
  if (!layer.data || !recipe.data) {
    return <Alert title="The recipe could not be loaded">{error?.message ?? NO_DATA}</Alert>;
  }
  if (!layer.data.layer.canManage) {
    return <Alert tone="info">Only whoever manages this layer can change its recipe.</Alert>;
  }
  return <EditForm layer={layer.data.layer} stored={recipe.data} available={available} />;
}

function EditForm({
  layer,
  stored,
  available,
}: {
  layer: Layer;
  stored: LayerRecipe;
  available: ReturnType<typeof useRecipeLayers>;
}) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const [first] = useState(() => draftOf(stored.recipe, available.byId));
  const form = useRecipeForm(first, available);
  const [follow, setFollow] = useState(stored.follow);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const before = useMemo(() => JSON.stringify(stored.recipe), [stored.recipe]);
  const changed = form.changed && JSON.stringify(form.recipe) !== before;
  const dirty = changed || follow !== stored.follow;
  const guard = useUnsavedChangesGuard(
    dirty && !sending,
    "The recipe has unsaved changes. They are lost if you leave.",
  );

  // Styles and maps are made for one kind of geometry.
  const family = geometryFamily(layer.geometryType);
  const next = form.result.shape.geometryFamily;
  const otherKind = changed && family && next && family !== next;

  async function save() {
    setError(null);
    const recipe = form.ready();
    if (!recipe || otherKind) return;
    setSending(true);
    try {
      await api<unknown>(recipeKey(layer.id), {
        method: "PUT",
        body: { ...(changed && { recipe, run: true }), follow },
      });
      void mutate(recipeKey(layer.id));
      void mutate(scheduleKey(layer.id));
      toast.success(
        changed
          ? "Saved. The layer is being made again, and keeps its data until that is done."
          : "Saved.",
      );
      navigate(`/layers/${layer.id}`);
    } catch (caught) {
      if (!form.refuse(caught)) setError(layerMessage(caught));
      setSending(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Edit recipe"
        breadcrumbs={[
          { label: "Layers", href: "/layers" },
          { label: layer.title, href: `/layers/${layer.id}` },
          { label: "Edit recipe" },
        ]}
        description="How this layer is made from other layers. Its title, styles, permissions and maps stay."
      />
      <div
        ref={form.formRef}
        className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]"
      >
        <RecipeEditor {...form.editor} />
        <div className="lg:sticky lg:top-4 lg:row-span-2">
          <RecipeResult {...form.result} />
        </div>
        <Card>
          <div className="space-y-5">
            <FollowField checked={follow} onChange={setFollow} />
            {otherKind && (
              <Alert title={`The layer has ${FAMILY_LABEL[family].toLowerCase()}`}>
                This recipe would give it {FAMILY_LABEL[next].toLowerCase()}, which its styles and
                maps can't show. Change the steps, or make a new layer from other layers.
              </Alert>
            )}
            {error && <Alert title="The recipe could not be saved">{error}</Alert>}
            {form.checkError && !error && (
              <Alert tone="warning" title="The recipe could not be checked">
                {form.checkError.message}
              </Alert>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <ButtonLink href={`/layers/${layer.id}`}>Cancel</ButtonLink>
              <Button
                variant="primary"
                busy={sending}
                disabled={!dirty || Boolean(otherKind)}
                onClick={() => void save()}
              >
                {changed ? "Save and make again" : "Save"}
              </Button>
            </div>
          </div>
        </Card>
      </div>
      {guard.dialog}
    </div>
  );
}
