/** The state that a new recipe and a changed one share (D-253). */
import type { Recipe, RecipeProblem } from "@karta/job-types/recipe";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api/client.ts";
import { type RecipeLayers, useRecipeCheck } from "./api.ts";
import { fieldsOf, type RecipeDraft, readDraft, toolOf } from "./draft.ts";
import { cutTitle, describeRecipe, HIDDEN_LAYER, LEVEL_TITLES, suggestTitle } from "./words.ts";

export function useRecipeForm(
  first: RecipeDraft,
  { layers, byId, manifests }: Pick<RecipeLayers, "layers" | "byId" | "manifests">,
  /** The made layer whose recipe it is, if there is one. */
  layerId?: string,
) {
  const [initial] = useState(first);
  const [draft, setDraft] = useState(initial);
  const [showMissing, setShowMissing] = useState(false);
  /** What the server refused, for as long as the recipe is the one it refused. */
  const [refused, setRefused] = useState<{ sent: string; problems: RecipeProblem[] } | null>(null);
  const local = useMemo(() => readDraft(draft, byId, [], manifests), [draft, byId, manifests]);
  const { recipe } = local;
  const { check, error: checkError, checking } = useRecipeCheck(recipe, layerId);
  const text = recipe && JSON.stringify(recipe);
  const said = refused !== null && refused.sent === text ? refused.problems : check?.problems;
  const read = useMemo(
    () => (said?.length ? readDraft(draft, byId, said, manifests) : local),
    [draft, byId, said, manifests, local],
  );
  const words = {
    nameOf: (id: string) => byId.get(id)?.title ?? HIDDEN_LAYER,
    attributesOf: (id: string) => byId.get(id)?.attributes ?? [],
    toolTitle: (name: string) => toolOf(manifests, name)?.title,
  };
  const source = byId.get(draft.source);

  // To the first problem, once it is drawn.
  const formRef = useRef<HTMLDivElement>(null);
  const [toProblem, setToProblem] = useState(0);
  useEffect(() => {
    if (toProblem === 0) return;
    const at = formRef.current?.querySelector<HTMLElement>("[aria-invalid=true], [role=alert]");
    at?.scrollIntoView?.({ block: "center" });
    if (at?.matches("input, button")) at.focus({ preventScroll: true });
  }, [toProblem]);
  const goToProblem = () => setToProblem((count) => count + 1);

  return {
    formRef,
    draft,
    recipe,
    /** Puts another recipe in its place. */
    open: (next: RecipeDraft) => {
      setShowMissing(false);
      setDraft(next);
    },
    changed: draft !== initial,
    title: recipe ? suggestTitle(recipe, words) : cutTitle(source?.title ?? ""),
    goToProblem,
    /** The recipe when it can be sent; else says what is in the way. */
    ready: (): Recipe | null => {
      setShowMissing(true);
      if (recipe && !said?.length) return recipe;
      goToProblem();
      return null;
    },
    /** Takes a refusal of the recipe itself and puts it beside its steps. False for others. */
    refuse: (caught: unknown): boolean => {
      if (!(caught instanceof ApiError) || !Array.isArray(caught.details.problems)) return false;
      const list = caught.details.problems as RecipeProblem[];
      if (list.length === 0 || text === null) return false;
      setRefused({ sent: text, problems: list });
      goToProblem();
      return true;
    },
    editor: {
      draft,
      read,
      layers,
      byId,
      manifests,
      showMissing,
      onChange: setDraft,
    },
    result: {
      sentence: recipe && describeRecipe(recipe, words),
      shape: check?.steps.at(-1) ?? read.result,
      sourceFields: source ? fieldsOf(source) : [],
      fieldTitles: new Map(
        draft.steps.flatMap((step): [string, string | undefined][] =>
          step.tool === "contours"
            ? LEVEL_TITLES
            : (toolOf(manifests, step.name)?.output.fields ?? []).map(({ name, title }) => [
                name,
                title,
              ]),
        ),
      ),
      checking,
    },
    checkError,
  };
}
