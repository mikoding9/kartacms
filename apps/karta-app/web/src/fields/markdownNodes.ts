/**
 * Markdown to DOM nodes (D-189), with the parser: import it only through
 * `showMarkdown` (markdown.ts), which loads it when a text needs it.
 *
 * The text is data that anybody with write access typed. Only the node types below
 * are drawn, from elements and text nodes, never from HTML; everything else shows as
 * its own source. Links get the check of a link field (`webAddress`), those
 * in a map's own texts also that of a button (`addressHere`), and a picture is a link, so
 * that nothing is loaded from its host.
 */
import { addressHere, filtersThisMap } from "@karta/job-types/map-page";
import type { Definition, Nodes, Parents, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmAutolinkLiteralFromMarkdown } from "mdast-util-gfm-autolink-literal";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { webAddress } from "./format.ts";
import type { MarkdownOptions } from "./markdown.ts";

/** Nested deeper, a node shows as its source. */
const MAX_DEPTH = 24;

/**
 * What takes the parser long, or all of its stack: quotes and lists in one another on
 * one line, and more of these than anybody writes in a text of this length.
 */
const NESTED = /^(?:[ \t]*(?:>|[-*+][ \t]|\d{1,9}[.)][ \t])){10}/m;
const LIMITS: [RegExp, number][] = [
  [/\r\n?|\n/g, 2500],
  [/^[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])/gm, 500],
  [/([*_~])\1*/g, 2000],
  [/`+/g, 1300],
  // Each can begin code that never ends, which the parser looks for to the end of the text.
  [/\\`/g, 150],
  [/\[/g, 1100],
  [/!\[/g, 300],
  [/\]\(/g, 1000],
  [/\\/g, 1000],
  [/</g, 1000],
];

/** Whether the parser would hold the page up. Each check reads the text once. */
export function isTangled(source: string): boolean {
  return (
    NESTED.test(source) || LIMITS.some(([what, most]) => (source.match(what)?.length ?? 0) > most)
  );
}

/** Longer runs of a mark are a line to write on, not Markdown. */
const LONG_RUN = /(\\?)[*_~]{7,}/g;
/** Bare addresses in longer words stay text: the parser looks for their end again and again. */
const LONG_WORD = 2000;
/** Comments and the like: the parser reads to the end of the text for each. */
const MAX_COMMENTS = 50;
const STAND_INS: Record<string, string> = {
  "*": "\uE100",
  _: "\uE101",
  "~": "\uE102",
  ":": "\uE103",
  ".": "\uE104",
  "<": "\uE105",
};
const ORIGINALS = new Map(Object.entries(STAND_INS).map(([char, other]) => [other, char]));
const standIns = (text: string) => text.replace(/[*_~:.<]/g, (char) => STAND_INS[char] ?? char);

/**
 * The text with other characters in place of what the parser is slow with, each as
 * long as its original, so that positions hold; `restored` puts them back.
 */
export function eased(source: string): string {
  const comments = source.match(/<[!?]/g)?.length ?? 0;
  return (comments > MAX_COMMENTS ? source.replace(/<(?=[!?])/g, standIns) : source)
    .replace(/[^\r\n]+/g, (line) =>
      // A line of one mark alone is a rule or a fence, and one may name the fence's language.
      /^\s*([*_~])(?:\s*\1)*\s*$|^\s*~+[^~]*$/.test(line)
        ? line
        : line.replace(LONG_RUN, (run, slash: string) =>
            slash ? run.slice(0, 2) + standIns(run.slice(2)) : standIns(run),
          ),
    )
    .replace(/\S+/g, (word) =>
      word.length < LONG_WORD ? word : word.replace(/:(?=\/\/)|(?<=www)\./gi, standIns),
    );
}

const restored = (text: string) =>
  text.replace(/[\uE100-\uE105]/g, (char) => ORIGINALS.get(char) ?? char);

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
  /** Those that a link or a picture uses: the others are shown. */
  used: Set<Definition>;
  /** Checked addresses: many links can share one long definition. */
  addresses: Map<string, string | undefined>;
  depth: number;
  /** A line break in the text is one on the page. */
  breaks: boolean;
  /** Links may stay on this site. */
  linksHere: boolean;
  /** Links don't nest. */
  inLink: boolean;
}

/** The text as nodes; null when it is better shown as it is. */
export function renderMarkdown(
  text: string,
  { breaks = false, linksHere = false }: MarkdownOptions = {},
): DocumentFragment | null {
  // The parser drops a byte order mark, and would count without it.
  const source = text.replace(/^\uFEFF/, "");
  // With stand-ins of its own, they could not be told apart.
  if (isTangled(source) || /[\uE100-\uE105]/.test(source)) return null;
  const tree = fromMarkdown(eased(source), OPTIONS);
  const root = document.createDocumentFragment();
  const definitions = new Map<string, Definition>();
  const references: string[] = [];
  const waiting: Nodes[] = [tree];
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    // From the last to the first, so that the first of a name wins.
    if (node.type === "definition") definitions.set(node.identifier, node);
    if (node.type === "linkReference" || node.type === "imageReference") {
      references.push(node.identifier);
    }
    if ("children" in node) for (const child of node.children) waiting.push(child);
  }
  addChildren(root, tree, {
    source,
    definitions,
    used: new Set(references.flatMap((name) => definitions.get(name) ?? [])),
    addresses: new Map(),
    depth: 0,
    breaks,
    linksHere,
    inLink: false,
  });
  // Only marks, such as "#": better those than nothing.
  return root.textContent?.trim() || root.querySelector("hr") ? root : null;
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
      return withBreaks(restored(node.value), context);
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
      return withText("code", restored(node.value));
    case "code": {
      const block = document.createElement("pre");
      block.append(withText("code", restored(node.value)));
      return block;
    }
    case "break":
      return document.createElement("br");
    case "thematicBreak":
      return document.createElement("hr");
    case "table":
      return drawTable(node, context);
    case "link":
      return drawLink(node, node.url, context);
    case "linkReference": {
      const target = context.definitions.get(node.identifier);
      if (!target) return sourceOf(node, context);
      return drawLink(node, target.url, context);
    }
    case "image":
      return drawPicture(node.alt, node.url, context);
    case "imageReference": {
      const target = context.definitions.get(node.identifier);
      if (!target) return sourceOf(node, context);
      return drawPicture(node.alt, target.url, context);
    }
    case "definition": {
      if (context.used.has(node)) return document.createDocumentFragment();
      // "[Note]: ok" is one too, and nobody should miss it.
      const line = document.createElement("p");
      line.append(sourceOf(node, context));
      return line;
    }
    default:
      // HTML too: its source is its value.
      return sourceOf(node, context);
  }
}

function withBreaks(text: string, { breaks }: Context): Node {
  const [first = "", ...lines] = breaks ? text.split("\n") : [text];
  if (lines.length === 0) return document.createTextNode(first);
  const nodes = document.createDocumentFragment();
  nodes.append(first, ...lines.flatMap((line) => [document.createElement("br"), line]));
  return nodes;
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
  const own = "value" in node ? restored(node.value) : "";
  return document.createTextNode(
    from === undefined || to === undefined ? own : source.slice(from, to),
  );
}

/**
 * The author's own title is left out: it could name another address than the real one,
 * which stands there instead.
 */
function anchor(url: string, context: Context) {
  const { addresses } = context;
  if (!addresses.has(url)) {
    const address = restored(url);
    const here = context.linksHere ? addressHere(address) : null;
    addresses.set(url, here ?? webAddress(address, false));
  }
  const href = addresses.get(url);
  if (!href || context.inLink) return undefined;
  const link = document.createElement("a");
  link.href = href;
  // Another filter for this map: the page follows its address (ViewerApp).
  if (!filtersThisMap(href)) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  link.title = href;
  return link;
}

/** A link, or only what it says when its address isn't a web one. */
function drawLink(node: Parents, url: string, context: Context): Node {
  const link = anchor(url, context);
  const into = link ?? document.createDocumentFragment();
  addChildren(into, node, link ? { ...context, inLink: true } : context);
  return into;
}

function drawPicture(alt: string | null | undefined, url: string, context: Context): Node {
  const text = restored(alt?.trim() || "Picture");
  const link = anchor(url, context);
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
