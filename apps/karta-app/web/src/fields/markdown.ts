/**
 * Markdown fields (D-189) and descriptions (D-201), the light part: a line without marks for a table cell or a
 * title, and `showMarkdown`, which loads the parser (markdownNodes.ts) only when a text
 * is about to be shown.
 */
import "./markdown.css";

type Render = typeof import("./markdownNodes.ts").renderMarkdown;
let ready: Render | undefined;

/** Longer texts are shown as they are. */
export const MAX_MARKDOWN = 20_000;

export interface MarkdownOptions {
  /**
   * For descriptions, which were plain text once: a line break stays one, where
   * Markdown would join the lines.
   */
  breaks?: boolean;
  /**
   * For the texts of a map, which its author writes: links may also lead to a path on
   * this site, or to `#filter=…`. Never for a field's values.
   */
  linksHere?: boolean;
}

/** What may be a mark or an address. A text without any looks the same undrawn. */
const MAYBE_MARKED =
  /[*_~`#<>|[\]\\&@]|^\s*(?:[-+=]|\d{1,9}[.)]\s)|^(?: {4}|\t)|https?:\/\/|www\./im;

/**
 * Fills the element with the text, at first as it is, then drawn. `changed` is called
 * once it is drawn. Whatever goes wrong, the text stays. Answers how to stop: the
 * element isn't touched after that.
 */
export function showMarkdown(
  element: HTMLElement,
  source: string,
  changed: () => void = () => {},
  { breaks = false, linksHere = false }: MarkdownOptions = {},
): () => void {
  let stopped = false;
  element.classList.add("karta-markdown", "karta-markdown-plain");
  element.textContent = source;
  const draw = (render: Render) => {
    if (stopped) return;
    let nodes: DocumentFragment | null;
    try {
      nodes = render(source, { breaks, linksHere });
    } catch {
      return;
    }
    if (!nodes) return;
    element.classList.remove("karta-markdown-plain");
    element.replaceChildren(nodes);
    changed();
  };
  const plain = breaks && !MAYBE_MARKED.test(source);
  if (!plain && source.trim() !== "" && source.length <= MAX_MARKDOWN) {
    if (ready) draw(ready);
    else {
      import("./markdownNodes.ts").then(
        (module) => {
          ready = module.renderMarkdown;
          draw(ready);
        },
        () => {},
      );
    }
  }
  return () => {
    stopped = true;
  };
}

/** No more of a line than this is looked at. */
const LINE = 500;
const TRIES = 20;

/**
 * The first line with words in it, without the usual marks. Not a parser: it runs for
 * each cell of a table, and an odd line keeps a mark or two.
 */
export function markdownLine(text: string): string {
  let first = "";
  let at = 0;
  for (let tries = 0; tries < TRIES; tries += 1) {
    const next = /\S/g;
    next.lastIndex = at;
    const start = next.exec(text)?.index;
    if (start === undefined) break;
    const end = /[\r\n]/g;
    end.lastIndex = start;
    at = end.exec(text)?.index ?? text.length;
    const line = text.slice(start, Math.min(at, start + LINE)).trim();
    first ||= line;
    const plain = isOnlyMarks(line) ? "" : withoutMarks(line);
    if (plain) return plain;
  }
  // Nothing but marks: better those than an empty cell.
  return first;
}

/** A rule, a fence, the line under a heading or a table's head, or a link's definition. */
const isOnlyMarks = (line: string) =>
  /^(?:[-=*_|:\s]+|(?:`{3}|~{3})[^`]*|\[[^\]]+\]:\s*\S+.*)$/.test(line);

/** Quote, heading, list item. */
const BLOCK = /^(?:>|#{1,6}(?=\s|$)|[-*+](?=\s)|\d{1,9}[.)](?=\s))\s*/;
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  nbsp: " ",
};

function withoutMarks(line: string): string {
  // Escaped characters and code stay as they are: they wait outside the text.
  const kept: string[] = [];
  const keep = (text: string) => `\uE000${kept.push(text) - 1}\uE001`;
  let text = line.replace(/[\uE000\uE001]/g, "");
  for (let depth = 0; depth < 10 && BLOCK.test(text); depth += 1) text = text.replace(BLOCK, "");
  return text
    .replace(/\\([!-/:-@[-`{-~])/g, (_, char: string) => keep(char))
    .replace(/(`{1,3})([^`]+)\1/g, (_, _marks, code: string) => keep(code.trim()))
    .replace(/\s#+\s*$/, "")
    .replace(/^\|\s*|\s*\|$/g, "")
    .replace(/!?\[([^[\]]*)\](?:\([^()]*(?:\([^()]*\)[^()]*)?\)|\[[^[\]]*\])/g, "$1")
    .replace(/<((?:https?:\/\/|mailto:)[^<>\s]+)>/gi, "$1")
    .replace(/(\*{1,3}|~~)(?=\S)([^*~]*[^*~\s])\1/g, "$2")
    .replace(/(\*{1,3}|~~)(?=\S)([^*~]*[^*~\s])\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)([^_]*[^_\s])\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name] ?? "")
    .replace(/\uE000(\d+)\uE001/g, (_, index: string) => kept[Number(index)] ?? "")
    .trim();
}
