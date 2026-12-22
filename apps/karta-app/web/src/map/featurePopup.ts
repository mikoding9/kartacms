/**
 * The content of the feature-inspection popup. Built from DOM nodes with
 * textContent only: property names and values are user data and never go
 * through innerHTML.
 */

export interface InspectedFeature {
  id?: string | number | undefined;
  properties: Record<string, unknown> | null | undefined;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function featurePopupContent(feature: InspectedFeature): HTMLElement {
  const root = document.createElement("div");
  root.className = "karta-feature-popup max-h-64 overflow-auto text-xs text-neutral-800";

  const heading = document.createElement("p");
  heading.className = "mb-1 font-medium";
  heading.textContent =
    feature.id === undefined || feature.id === null ? "Feature" : `Feature ${feature.id}`;
  root.append(heading);

  const entries = Object.entries(feature.properties ?? {});
  if (entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "text-neutral-500";
    empty.textContent = "No attributes";
    root.append(empty);
    return root;
  }

  const list = document.createElement("dl");
  list.className = "grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5";
  for (const [name, value] of entries) {
    const term = document.createElement("dt");
    term.className = "font-medium text-neutral-600";
    term.textContent = name;
    const detail = document.createElement("dd");
    detail.className = "break-all";
    detail.textContent = formatValue(value);
    list.append(term, detail);
  }
  root.append(list);
  return root;
}
