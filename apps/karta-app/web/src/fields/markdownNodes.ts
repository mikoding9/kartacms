/**
 * Markdown to DOM nodes (D-189), with the parser: import it only through
 * `showMarkdown` (markdown.ts), which loads it when a text needs it.
 *
 * The text is data that anybody with write access typed. Only the node types below
 * are drawn, from elements and text nodes, never from HTML; everything else shows as
 * its own source. Links get the check of a link field (`webAddress`), and a picture is
 * a link, so that nothing is loaded from its host.
 */
import type { Definition, Nodes, Parents, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmAutolinkLiteralFromMarkdown } from "mdast-util-gfm-autolink-literal";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { webAddress } from "./format.ts";

/** Nested deeper, a node shows as its source. */
const MAX_DEPTH = 24;

/**
 * What takes the parser seconds or all of its stack: quotes and lists in one another
 * on one line, very long runs of marks, and very long bare addresses. Nobody writes
 * these, nor as many lines or marks as below in a text of this length.
 */
const TANGLED = [
  /^(?:[ \t]*(?:>|[-*+][ \t]|\d{1,9}[.)][ \t])){10}/m,
  /([*_~])\1{40}[^\n]*[^*_~\s]|[^*_~\s][^\n]*([*_~])\2{40}/,
  /(?:https?:\/\/|www\.)\S{2000}/i,
];
const MAX_LINES = 4000;
const MAX_MARKS = 2500;

const isTangled = (source: string) =>
  TANGLED.some((pattern) => pattern.test(source)) ||
  (source.match(/\r\n?|\n/g)?.length ?? 0) > MAX_LINES ||
  (source.match(/[*_~]+/g)?.length ?? 0) > MAX_MARKS;

const OPTIONS = {
  extensions: [gfmTable(), gfmStrikethrough(), gfmAutolinkLiteral()],
  mdastExtensions: [
    gfmTableFromMarkdown(),
    gfmStrikethroughFromMarkdown(),
    gfmAutolinkLiteralFromMarkdown(),
  ],
};

interface Context {
  source: string;
  definitions: Map<string, Definition>;
  /** Checked addresses: many links can share one long definition. */
  addresses: Map<string, string | undefined>;
  depth: number;
  /** Links don't nest. */
  inLink: boolean;
}

/** The text as nodes; null when it is better shown as it is. */
export function renderMarkdown(text: string): DocumentFragment | null {
  // The parser drops a byte order mark, and would count without it.
  const source = text.replace(/^\uFEFF/, "");
  if (isTangled(source)) return null;
  const tree = fromMarkdown(source, OPTIONS);
  const root = document.createDocumentFragment();
  const definitions = new Map<string, Definition>();
  const waiting: Nodes[] = [tree];
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    // From the last to the first, so that the first of a name wins.
    if (node.type === "definition") definitions.set(node.identifier, node);
    if ("children" in node) for (const child of node.children) waiting.push(child);
  }
  addChildren(root, tree, {
    source,
    definitions,
    addresses: new Map(),
    depth: 0,
    inLink: false,
  });
  return root;
}

function addChildren(parent: Node, node: Parents, context: Context) {
  const inner = { ...context, depth: context.depth + 1 };
  for (const child of node.children) {
    parent.appendChild(inner.depth > MAX_DEPTH ? sourceOf(child, context) : draw(child, inner));
  }
}

function draw(node: Nodes, context: Context): Node {
  switch (node.type) {
    case "text":
      return document.createTextNode(node.value);
    case "paragraph":
      return withChildren("p", node, context);
    case "heading":
      // Under a popup's title or the feature panel's h3.
      return withChildren(`h${Math.min(node.depth + 3, 6)}` as "h4", node, context);
    case "strong":
      return withChildren("strong", node, context);
    case "emphasis":
      return withChildren("em", node, context);
    case "delete":
      return withChildren("del", node, context);
    case "blockquote":
      return withChildren("blockquote", node, context);
    case "list": {
      const list = document.createElement(node.ordered ? "ol" : "ul");
      if (node.ordered && typeof node.start === "number" && node.start !== 1) {
        list.setAttribute("start", String(node.start));
      }
      const loose = node.spread || node.children.some((item) => item.spread);
      if (loose) list.className = "karta-markdown-loose";
      addChildren(list, node, context);
      return list;
    }
    case "listItem":
      return withChildren("li", node, context);
    case "inlineCode":
      return withText("code", node.value);
    case "code": {
      const block = document.createElement("pre");
      block.append(withText("code", node.value));
      return block;
    }
    case "break":
      return document.createElement("br");
    case "thematicBreak":
      return document.createElement("hr");
    case "table":
      return drawTable(node, context);
    case "link":
      return drawLink(node, node.url, node.title, context);
    case "linkReference": {
      const target = context.definitions.get(node.identifier);
      if (!target) return sourceOf(node, context);
      return drawLink(node, target.url, target.title, context);
    }
    case "image":
      return drawPicture(node.alt, node.url, node.title, context);
    case "imageReference": {
      const target = context.definitions.get(node.identifier);
      if (!target) return sourceOf(node, context);
      return drawPicture(node.alt, target.url, target.title, context);
    }
    case "definition":
      return document.createDocumentFragment();
    default:
      // HTML too: its source is its value.
      return sourceOf(node, context);
  }
}

function withText<K extends keyof HTMLElementTagNameMap>(tag: K, text: string) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function withChildren(tag: keyof HTMLElementTagNameMap, node: Parents, context: Context) {
  const element = document.createElement(tag);
  addChildren(element, node, context);
  return element;
}

/** What was written for this node. */
function sourceOf(node: Nodes, { source }: Context): Text {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  const own = "value" in node ? node.value : "";
  return document.createTextNode(
    from === undefined || to === undefined ? own : source.slice(from, to),
  );
}

function anchor(url: string, title: string | null | undefined, context: Context) {
  const { addresses } = context;
  if (!addresses.has(url)) addresses.set(url, webAddress(url, false));
  const href = addresses.get(url);
  if (!href || context.inLink) return undefined;
  const link = document.createElement("a");
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (title) link.title = title;
  return link;
}

/** A link, or only what it says when its address isn't a web one. */
function drawLink(
  node: Parents,
  url: string,
  title: string | null | undefined,
  context: Context,
): Node {
  const link = anchor(url, title, context);
  const into = link ?? document.createDocumentFragment();
  addChildren(into, node, link ? { ...context, inLink: true } : context);
  return into;
}

function drawPicture(
  alt: string | null | undefined,
  url: string,
  title: string | null | undefined,
  context: Context,
): Node {
  const text = alt?.trim() || "Picture";
  const link = anchor(url, title, context);
  if (!link) return document.createTextNode(text);
  link.textContent = text;
  return link;
}

function drawTable({ align, children: [head, ...rows] }: Table, context: Context): Node {
  // Scrolls by itself when it is wider than its place.
  const frame = document.createElement("div");
  frame.className = "karta-markdown-table";
  const table = document.createElement("table");
  const addRow = (section: HTMLElement, row: Table["children"][number], tag: "th" | "td") => {
    const line = document.createElement("tr");
    row.children.forEach((cell, index) => {
      const element = withChildren(tag, cell, context);
      const side = align?.[index];
      if (side) element.style.textAlign = side;
      if (tag === "th") element.setAttribute("scope", "col");
      line.append(element);
    });
    section.append(line);
  };
  if (head) {
    const section = document.createElement("thead");
    addRow(section, head, "th");
    table.append(section);
  }
  if (rows.length > 0) {
    const section = document.createElement("tbody");
    for (const row of rows) addRow(section, row, "td");
    table.append(section);
  }
  frame.append(table);
  return frame;
}
