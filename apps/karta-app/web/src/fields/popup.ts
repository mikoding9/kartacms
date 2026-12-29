/**
 * A feature's popup (D-159), for the viewer and the admin's maps. Built from DOM
 * nodes with textContent only: labels and values are user data and never go through
 * innerHTML. Hidden fields (`popup: false`) and empty values are left out.
 *
 * `popupContent` makes the content; `startPopup`, called once it is on the page, does
 * what needs it there: cutting long texts and drawing Markdown (D-189).
 */
import "./popup.css";
import type { OpenPopup } from "../attachments/popup.ts";
import { type FieldView, formatField, formatLine, orderFields } from "./format.ts";
import { showMarkdown } from "./markdown.ts";

export const MAX_ROWS = 50;

/** Shorter texts never fill six lines, however narrow their column. */
const MAYBE_LONG = 80;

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
  return { title: formatLine(value, field), subtitle: layerTitle };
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

/** An author's own text for the popup (D-206), in Markdown; `startPopup` draws it. */
export function popupText(text: string, extra?: HTMLElement | undefined): HTMLElement {
  const root = document.createElement("div");
  root.className = "karta-popup";
  root.append(element("div", "karta-popup-text", text));
  if (extra) root.append(extra);
  return root;
}

function detail(value: unknown, field: FieldView | undefined, label: string): HTMLElement {
  const { text, full, href, image, markdown } = formatField(value, field);
  const isLong = !href && (markdown || text.length > MAYBE_LONG);
  const node = element("dd", "", href || isLong ? "" : text);
  if (full) node.title = full;
  if (isLong) {
    const long = element("div", "karta-popup-long", text);
    if (markdown) long.classList.add("karta-markdown", "karta-markdown-plain");
    long.dataset.label = label;
    node.append(long);
  }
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

/**
 * Call it once the content is on the page. Cuts long texts to some lines with "Show
 * more", and draws Markdown, loading its parser first when needed; the popup is placed
 * again whenever its height changes. Closing the popup, or the answer, ends it.
 */
export function startPopup(content: HTMLElement, popup?: OpenPopup): () => void {
  const place = () => popup?.setLngLat(popup.getLngLat());
  const stops: (() => void)[] = [];
  let cut = false;
  for (const long of content.querySelectorAll<HTMLElement>(".karta-popup-long")) {
    const measure = cutLong(long, place);
    stops.push(watchSize(long, () => measure() && place()));
    if (long.classList.contains("karta-markdown")) {
      stops.push(
        showMarkdown(long, long.textContent ?? "", () => {
          measure();
          place();
        }),
      );
    }
    cut = measure() || cut;
  }
  if (cut) place();
  for (const text of content.querySelectorAll<HTMLElement>(".karta-popup-text")) {
    stops.push(showMarkdown(text, text.textContent ?? "", place, { linksHere: true }));
  }
  const stop = () => {
    for (const end of stops) end();
  };
  popup?.on("close", stop);
  return stop;
}

/** Calls back when the size changes, as when a font arrives after the first look. */
function watchSize(node: HTMLElement, changed: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(changed);
  observer.observe(node);
  return () => observer.disconnect();
}

/**
 * Cuts a text that is too long. Answers how to look again after its content or size
 * changed, which says whether it was cut only now.
 */
function cutLong(long: HTMLElement, place: () => void): () => boolean {
  let open = false;
  const button = element("button", "karta-popup-toggle", "");
  button.type = "button";
  button.hidden = true;
  long.after(button);

  let wasCut = false;
  const update = () => {
    long.classList.toggle("karta-popup-cut", !open);
    const isCut = !open && long.scrollHeight > long.clientHeight + 1;
    // Without the class it grows with its content, which is what tells of a change.
    if (!isCut) long.classList.remove("karta-popup-cut");
    if (!open) {
      long.scrollTop = 0;
      button.hidden = !isCut;
    }
    button.textContent = open ? "Show less" : "Show more";
    button.setAttribute("aria-label", `${button.textContent} of ${long.dataset.label}`);
    button.setAttribute("aria-expanded", String(open));
    // What is cut off can't be reached with the keyboard either, wholly or in part.
    const bottom = long.getBoundingClientRect().bottom;
    for (const item of long.querySelectorAll("a, pre, .karta-markdown-table")) {
      item.toggleAttribute("inert", isCut && item.getBoundingClientRect().bottom > bottom + 1);
    }
    const isNew = isCut && !wasCut;
    wasCut = isCut;
    return isNew;
  };
  button.addEventListener("click", () => {
    open = !open;
    update();
    place();
  });
  return update;
}
