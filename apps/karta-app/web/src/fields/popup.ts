/**
 * A feature's popup (D-159), for the viewer and the admin's maps. Built from DOM
 * nodes with textContent only: labels and values are user data and never go through
 * innerHTML. Hidden fields (`popup: false`) and empty values are left out.
 */
import "./popup.css";
import { type FieldView, formatField, orderFields } from "./format.ts";

export const MAX_ROWS = 50;

type Properties = Record<string, unknown> | null | undefined;

const isEmpty = (value: unknown) =>
  value === null || value === undefined || (typeof value === "string" && value.trim() === "");

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

/** The popup title's value over the layer's title; without a value, the layer's title alone. */
export function popupHeading(
  layerTitle: string,
  popupTitle: string | null,
  properties: Properties,
  fields: readonly FieldView[],
): { title: string; subtitle?: string } {
  if (popupTitle === null || !properties || !Object.hasOwn(properties, popupTitle)) {
    return { title: layerTitle };
  }
  const value = properties[popupTitle];
  if (isEmpty(value)) return { title: layerTitle };
  const field = fields.find((item) => item.name === popupTitle);
  return { title: formatField(value, field).text, subtitle: layerTitle };
}

export function popupContent({
  title,
  subtitle,
  properties,
  fields,
  extra,
  maxRows = MAX_ROWS,
}: {
  title: string;
  subtitle?: string;
  properties: Properties;
  fields: readonly FieldView[];
  /** Shown under the title: the feature's photos and files (attachments/popup.ts). */
  extra?: HTMLElement | undefined;
  maxRows?: number;
}): HTMLElement {
  const root = document.createElement("div");
  root.className = "karta-popup";
  root.append(element("p", "karta-popup-title", title));
  if (subtitle) root.append(element("p", "karta-popup-note", subtitle));
  if (extra) root.append(extra);

  const byName = new Map(fields.map((field) => [field.name, field]));
  const values = properties ?? {};
  const filled = orderFields(Object.keys(values), fields).filter((name) => !isEmpty(values[name]));
  const names = filled.filter((name) => byName.get(name)?.popup !== false);

  if (names.length > 0) {
    const list = document.createElement("dl");
    for (const name of names.slice(0, maxRows)) {
      const field = byName.get(name);
      const label = field?.label || name;
      const term = element("dt", "", label);
      if (field?.description) term.title = field.description;
      list.append(term, detail(values[name], field, label));
    }
    root.append(list);
  } else if (filled.length === 0) {
    // Not said when everything is hidden on purpose.
    root.append(element("p", "karta-popup-note", "No attributes"));
  }

  const rest = names.length - maxRows;
  if (rest > 0) {
    const text = rest === 1 ? "1 more attribute not shown" : `${rest} more attributes not shown`;
    root.append(element("p", "karta-popup-note", text));
  }
  return root;
}

function detail(value: unknown, field: FieldView | undefined, label: string): HTMLElement {
  const { text, full, href, image } = formatField(value, field);
  const node = element("dd", "", href ? "" : text);
  if (full) node.title = full;
  if (!href) return node;
  const link = element("a", "", image ? "" : text);
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (image) {
    const picture = document.createElement("img");
    picture.alt = label;
    picture.setAttribute("loading", "lazy");
    picture.setAttribute("referrerpolicy", "no-referrer");
    // An image that does not load leaves its address as the link.
    picture.addEventListener("error", () => link.replaceChildren(text));
    // Last: setting the address starts the request.
    picture.src = image;
    link.append(picture);
  }
  node.append(link);
  return node;
}
