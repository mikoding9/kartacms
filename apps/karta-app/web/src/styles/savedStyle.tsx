/**
 * What both style editors do when the style they started from is changed elsewhere,
 * by someone or by a field's rename (D-178). A save names the version it started
 * from; a refused one (409 `style_changed`) keeps the edits and offers the saved style.
 */
import { useState } from "react";
import { ApiError, api } from "../api/client.ts";
import type { Style, StyleSpec } from "../api/types.ts";
import { Alert, Button } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { canonicalJson } from "./spec.ts";

export function useSavedStyle({
  style,
  saved,
  dirty,
  setSaved,
  show,
  onSaved,
}: {
  /** The style as the styles list has it now. */
  style: Style;
  /** The style the edits started from. */
  saved: Style;
  dirty: boolean;
  setSaved: (style: Style) => void;
  /** Starts the editor again from a style. */
  show: (style: Style) => void;
  /** Tells the list about a style loaded here. */
  onSaved: (style: Style) => void;
}) {
  const [seen, setSeen] = useState(style);
  const [changed, setChanged] = useState(false);
  const [loading, setLoading] = useState(false);
  if (style !== seen) {
    setSeen(style);
    if (style.updatedAt > saved.updatedAt) {
      // A new name is a new version of the same layers. Other layers replace only
      // what nobody is editing; else the next save says so.
      if (canonicalJson(style.spec) === canonicalJson(saved.spec)) setSaved(style);
      else if (!dirty) show(style);
    }
  }

  async function load() {
    setLoading(true);
    try {
      const { styles } = await api<{ styles: Style[] }>(`/api/layers/${saved.layerId}/styles`);
      const current = styles.find((item) => item.id === saved.id);
      if (!current) {
        toast.error("It was deleted.", "The saved style could not be loaded");
        return;
      }
      show(current);
      onSaved(current);
      setChanged(false);
    } catch (error) {
      toast.error(
        error instanceof ApiError ? error.message : "Something went wrong. Try again.",
        "The saved style could not be loaded",
      );
    } finally {
      setLoading(false);
    }
  }

  return {
    changed,
    loading,
    load: () => void load(),
    save: (spec: StyleSpec) =>
      api<{ style: Style; warnings?: string[] }>(
        `/api/layers/${saved.layerId}/styles/${saved.id}`,
        {
          method: "PATCH",
          body: { spec, updatedAt: saved.updatedAt },
        },
      ),
    /** Takes a `style_changed`; false for any other error. */
    refuse: (error: unknown): boolean => {
      if (!(error instanceof ApiError) || error.code !== "style_changed") return false;
      setChanged(true);
      return true;
    },
    notice: changed && (
      <Alert tone="warning" title="This style changed since you opened it">
        <p>
          Your edits were not saved, and they are still here. To go on, load the saved style and
          make them again. Copy what you need first, for example from the JSON: loading drops them.
        </p>
        <Button className="mt-2" busy={loading} onClick={() => void load()}>
          Load the saved style
        </Button>
      </Alert>
    ),
  };
}
