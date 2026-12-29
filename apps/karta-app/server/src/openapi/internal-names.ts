/**
 * Finds internal operations in the pages people read (D-220): what a guide
 * tells someone to use has to be promised, or called experimental on that page (D-254). Imports only its neighbour, so that
 * CI runs it with plain Node (cli/api-guard.ts).
 */
import { isStable, type OpenApiDocument, operationsOf } from "./breaks.ts";

/** Pages that record how Karta is built, or was, rather than tell anyone what to call. */
const NOT_GUIDES =
  /^docs\/(architecture|decisions)\/|^docs\/(roadmap|status)\.md$|(^|\/)changelog\.mdx?$|^apps\/site\/plan\/|\/project\/(architecture|roadmap)\.mdx?$/i;

export const isGuide = (file: string) =>
  /^(docs|apps\/site)\/.*\.(md|mdx|astro|html|ts|tsx|js|mjs)$/.test(file) && !NOT_GUIDES.test(file);

interface Operation {
  name: string;
  method: string;
  segments: string[];
  stable: boolean;
  /** For people to try, so a page may name it if it says so (D-254). */
  experimental: boolean;
}

const segmentsOf = (path: string) => path.split("/").filter((s) => s !== "");

const isParameter = (segment: string) => segment.startsWith("{");

/** Not promised yet, and in a guide all the same, which says so (D-245). */
const DESCRIBED = new Set(["POST /api/mcp"]);

/** `…/{importId}/start` stands for any beginning. */
const ELLIPSIS = "…";

function matches(operation: Operation, written: string[]): boolean {
  const open = written[0] === ELLIPSIS;
  const said = open ? written.slice(1) : written;
  const path = open ? operation.segments.slice(-said.length) : operation.segments;
  return (
    said.length > 0 &&
    path.length === said.length &&
    path.every((s, i) => isParameter(s) || s === said[i]) &&
    // "…/{id}" alone says nothing about which operation it is.
    (!open || path.some((s) => !isParameter(s)))
  );
}

/** `/items/count` is the count, not the feature called "count". */
function closest(operations: Operation[]): Operation[] {
  const literal = (o: Operation) => o.segments.filter((s) => !isParameter(s)).length;
  const most = Math.max(...operations.map(literal));
  return operations.filter((o) => literal(o) === most);
}

/** The method a curl command uses; undefined when the text is no command. */
function methodOfCommand(command: string): string | undefined {
  const given = /(?:^|\s)(?:-X\s*|--request[\s=]+)["']?([A-Za-z]+)/.exec(command)?.[1];
  if (given) return given.toUpperCase();
  // `api` is the helper that docs/automation.md wraps around curl.
  if (!/(^|[\s$(])(curl|api)\s/.test(command)) return undefined;
  if (/\s(-T|--upload-file)\s/.test(command)) return "PUT";
  if (/\s(-G|--get)\s/.test(command)) return "GET";
  if (/\s(-d|--data[a-z-]*|--json|-F|--form[a-z-]*)[\s=]/.test(command)) return "POST";
  if (/\s(-I|--head)\s/.test(command)) return "HEAD";
  return "GET";
}

/** A path under /api or /pub, or one that begins with "…", with the method before it if any. */
const MENTION =
  /(?:\b(GET|POST|PUT|PATCH|DELETE)\s+)?["'`]?(?:https?:\/\/[^\s/"'`]+|\$\{?\w+\}?)?((?:\/(?:api|pub)|…)\/[^\s"'`)|,;?#]*)/g;

export interface InternalName {
  file: string;
  line: number;
  /** As the page writes it. */
  written: string;
  /** The internal operations it names. */
  operations: string[];
}

export function findInternalNames(
  pages: { file: string; text: string }[],
  documents: OpenApiDocument[],
): InternalName[] {
  const operations = documents.flatMap(operationsOf).map(({ name, operation }): Operation => {
    const [method = "", path = ""] = name.split(" ");
    const stable = isStable(operation) || DESCRIBED.has(name);
    const experimental = operation["x-stability-level"] === "experimental";
    return { name, method, segments: segmentsOf(path), stable, experimental };
  });
  return pages.flatMap(({ file, text }) => {
    const allowed = /\bexperimental\b/i.test(text)
      ? operations.map((o) => (o.experimental ? { ...o, stable: true } : o))
      : operations;
    let line = 1;
    // A command over several lines, each ending in a backslash, is read as one.
    return text.split(/(?<!\\)\n/).flatMap((command) => {
      const first = line;
      line += command.split("\n").length;
      return namesIn(command, allowed).map(({ at, ...found }) => ({
        file,
        line: first + command.slice(0, at).split("\n").length - 1,
        ...found,
      }));
    });
  });
}

function namesIn(command: string, operations: Operation[]) {
  return [...command.matchAll(MENTION)].flatMap((mention) => {
    const path = (mention[2] ?? "").replace(/[.:*\\]+$/, "");
    const at = mention.index;
    // The command around the path: from the last pipe before it to the next one.
    const start = command.lastIndexOf("|", at) + 1;
    const end = command.indexOf("|", at);
    const method = mention[1] ?? methodOfCommand(command.slice(start, end < 0 ? undefined : end));
    const same = operations.filter(
      (o) => (method === undefined || o.method === method) && matches(o, segmentsOf(path)),
    );
    if (same.length === 0) return [];
    // Where the text can mean several, it is fine if one of them is promised.
    const meant = closest(same);
    if (meant.some((o) => o.stable)) return [];
    return [
      {
        at,
        written: `${mention[1] ?? method ?? ""} ${path}`.trim(),
        operations: meant.map((o) => o.name),
      },
    ];
  });
}
