/** The basemap picked in any map preview, reused by every map for the browser session. */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/** null: the default basemap (no query parameter); "none": no basemap; otherwise a basemap id. */
export type BasemapChoice = string | null;

interface BasemapChoiceState {
  choice: BasemapChoice;
  setChoice: (choice: BasemapChoice) => void;
}

export const useBasemapChoice = create<BasemapChoiceState>()(
  persist(
    (set) => ({
      choice: null,
      setChoice: (choice) => set({ choice }),
    }),
    {
      name: "karta.basemap",
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({ choice: state.choice }),
    },
  ),
);

/** The style URL of a layer preview with the chosen basemap, and a style other than the default. */
export function layerStyleUrl(slug: string, choice: BasemapChoice, styleId?: string): string {
  const path = `/pub/layers/${encodeURIComponent(slug)}/style.json`;
  const query = new URLSearchParams();
  if (choice !== null) query.set("basemap", choice);
  if (styleId) query.set("style", styleId);
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}
