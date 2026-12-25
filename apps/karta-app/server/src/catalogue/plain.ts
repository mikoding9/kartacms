/**
 * A Markdown description (D-201) as one plain line, for search engines and link
 * previews, which show marks as they are. Not a parser: an odd text keeps a mark or
 * two. The panel's own is `markdownLine` (web/src/fields/markdown.ts).
 */

/** More than any summary shows; the rest isn't looked at. */
const MAX_READ = 2000;

/** Quotes, headings and list items, also in one another. */
const BLOCK = /^(?:\s*(?:>|#{1,6}(?=\s)|[-*+](?=\s)|\d{1,9}[.)](?=\s))){1,10}\s*/;
/** A rule, a fence, or the line under a heading or a table's head. */
const ONLY_MARKS = /^\s*(?:[-=*_|:\s]+|(?:`{3}|~{3})[^`]*)$/;

export function plainText(markdown: string): string {
  return markdown
    .slice(0, MAX_READ)
    .split(/\r\n?|\n/)
    .filter((line) => !ONLY_MARKS.test(line))
    .map((line) =>
      line
        .replace(BLOCK, "")
        .replace(/!?\[([^[\]]{0,500})\]\([^()\s]{0,1000}(?:\s"[^"]{0,200}")?\)/g, "$1")
        .replace(/<((?:https?:\/\/|mailto:)[^<>\s]{1,1000})>/gi, "$1")
        .replace(/(?<!\\)(\*{1,3}|~~|`)(?=\S)([^*~`]{0,1000}[^*~`\s\\])\1/g, "$2")
        .replace(/(?<!\\)(\*{1,3}|~~)(?=\S)([^*~]{0,1000}[^*~\s\\])\1/g, "$2")
        .replace(
          /(?<![\p{L}\p{N}_\\])(_{1,3})(?=\S)([^_]{0,1000}[^_\s])\1(?![\p{L}\p{N}_])/gu,
          "$2",
        )
        .replace(/\\([!-/:-@[-`{-~])/g, "$1")
        .trim(),
    )
    .filter(Boolean)
    .join(" ");
}
