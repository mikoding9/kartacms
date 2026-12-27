/** Loading a field's statistics for the style form: its common values, its range and the edges of classes. */
import { createContext, useContext, useRef, useState } from "react";
import { ApiError, api } from "../api/client.ts";
import type { AttributeStats } from "../api/types.ts";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

function statsUrl(layerId: string, attribute: string, classes = 5) {
  return `/api/layers/${layerId}/attributes/${encodeURIComponent(attribute)}/stats?classes=${classes}`;
}

/** Where the statistics come from when the server doesn't give them: for those who don't manage the layer. */
export const StatsSource = createContext<
  ((attribute: string, classes: number) => AttributeStats | null) | null
>(null);

/**
 * Loads stats for an attribute on demand; returns the loader and its state. An answer
 * that a later question has overtaken is null, and changes nothing. A `quiet` question
 * is for something the form can do without: it shows no spinner and no error.
 */
export function useStatsLoader(layerId: string) {
  const source = useContext(StatsSource);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const last = useRef(0);
  async function load(
    attribute: string,
    classes?: number,
    quiet = false,
  ): Promise<AttributeStats | null> {
    if (quiet) {
      if (source) return source(attribute, classes ?? 5);
      return api<AttributeStats>(statsUrl(layerId, attribute, classes)).catch(() => null);
    }
    last.current += 1;
    const mine = last.current;
    if (source) {
      const stats = source(attribute, classes ?? 5);
      setError(
        stats ? null : "The map shows no feature with a value here. Move to where some are.",
      );
      return stats;
    }
    setLoading(true);
    setError(null);
    try {
      const stats = await api<AttributeStats>(statsUrl(layerId, attribute, classes));
      return mine === last.current ? stats : null;
    } catch (caught) {
      if (mine === last.current) setError(toMessage(caught));
      return null;
    } finally {
      if (mine === last.current) setLoading(false);
    }
  }
  return { load, loading, error };
}
