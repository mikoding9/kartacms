/**
 * The viewer's feature popup. Built from DOM nodes with textContent only:
 * property names and values are data from the map's layers and never go
 * through innerHTML. At most MAX_ROWS properties are shown.
 */

export const MAX_ROWS = 50;

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function popupContent(
  heading: string,
  properties: Record<string, unknown> | null | undefined,
  maxRows: number = MAX_ROWS,
): HTMLElement {
  const root = document.createElement("div");
  root.className = "karta-viewer-popup";

  const title = document.createElement("p");
  title.className = "karta-viewer-popup-title";
  title.textContent = heading;
  root.append(title);

  const entries = Object.entries(properties ?? {});
  if (entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "karta-viewer-popup-note";
    empty.textContent = "No attributes";
    root.append(empty);
    return root;
  }

  const list = document.createElement("dl");
  for (const [name, value] of entries.slice(0, maxRows)) {
    const term = document.createElement("dt");
    term.textContent = name;
    const detail = document.createElement("dd");
    detail.textContent = formatValue(value);
    list.append(term, detail);
  }
  root.append(list);

  if (entries.length > maxRows) {
    const more = document.createElement("p");
    more.className = "karta-viewer-popup-note";
    const rest = entries.length - maxRows;
    more.textContent =
      rest === 1 ? "1 more attribute not shown" : `${rest} more attributes not shown`;
    root.append(more);
  }
  return root;
}
