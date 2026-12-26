/**
 * The SVG check for uploaded icons (D-063). An icon is parsed as XML with a
 * strict, non-validating parser (saxes) and refused if anything in it could
 * run script or fetch something: the raw SVG is never served publicly, but
 * spreet renders it, and the admin panel may show it. The bytes that pass are
 * stored as uploaded; nothing is rewritten.
 */
import { SaxesParser, type SaxesTagNS } from "saxes";

export const SVG_NS = "http://www.w3.org/2000/svg";
const XHTML_NS = "http://www.w3.org/1999/xhtml";

/** Largest icon accepted, in bytes (D-063). */
export const MAX_SVG_BYTES = 256 * 1024;
/** Deeper nesting than this is refused; real icons are a few levels deep. */
const MAX_DEPTH = 64;
/** More elements than this is refused; it bounds the work spreet does. */
const MAX_ELEMENTS = 20_000;

export type SvgCheck = { ok: true } | { ok: false; reason: string };

/**
 * Elements refused wherever they appear, in any namespace (compared in lower
 * case): script and its SVG Tiny forms, embedded documents and media, and
 * raster images, which could point anywhere.
 */
const REFUSED_ELEMENTS = new Set([
  "script",
  "handler",
  "listener",
  "foreignobject",
  "image",
  "iframe",
  "embed",
  "object",
  "audio",
  "video",
  "canvas",
  "animation",
  "discard",
]);

/** SVG animation elements; refused when they target a link attribute. */
const ANIMATION_ELEMENTS = new Set(["animate", "set", "animatemotion", "animatetransform"]);

class Refused extends Error {}

/** Checks an uploaded icon. Never throws; the reason is written for people. */
export function checkSvg(bytes: Uint8Array): SvgCheck {
  try {
    run(bytes);
    return { ok: true };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    const message = e instanceof Error ? e.message : String(e);
    // saxes prefixes its messages with the position; keep them short.
    return { ok: false, reason: `The file is not well-formed XML: ${firstLine(message)}` };
  }
}

function run(bytes: Uint8Array): void {
  if (bytes.byteLength === 0) throw new Refused("The file is empty.");
  if (bytes.byteLength > MAX_SVG_BYTES) {
    throw new Refused(`The file is larger than ${MAX_SVG_BYTES / 1024} KB.`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new Refused("The file must be UTF-8 text.");
  }

  const parser = new SaxesParser({ xmlns: true, position: true });
  let depth = 0;
  let elements = 0;
  let sawRoot = false;
  /** Depth of the open <style> element, if inside one. */
  let styleDepth: number | undefined;

  parser.on("xmldecl", (decl) => {
    const encoding = decl.encoding?.toLowerCase();
    if (encoding && encoding !== "utf-8" && encoding !== "utf8" && encoding !== "us-ascii") {
      throw new Refused(`The file declares the encoding ${decl.encoding}; only UTF-8 is accepted.`);
    }
  });
  parser.on("doctype", () => {
    throw new Refused(
      "The SVG has a DOCTYPE line, which is not allowed. Save it as plain SVG, or delete that line.",
    );
  });
  parser.on("processinginstruction", (pi) => {
    throw new Refused(`The processing instruction <?${pi.target}?> is not allowed.`);
  });

  parser.on("opentag", (tag) => {
    depth++;
    elements++;
    if (depth > MAX_DEPTH) throw new Refused(`Elements are nested more than ${MAX_DEPTH} deep.`);
    if (elements > MAX_ELEMENTS)
      throw new Refused(`The file has more than ${MAX_ELEMENTS} elements.`);
    if (!sawRoot) {
      sawRoot = true;
      if (tag.local !== "svg" || tag.uri !== SVG_NS) {
        throw new Refused(
          `This is not an SVG icon: it must start with <svg xmlns="${SVG_NS}">. Export it again as SVG.`,
        );
      }
    }
    checkElement(tag);
    if (tag.local.toLowerCase() === "style" && styleDepth === undefined) styleDepth = depth;
  });
  parser.on("closetag", () => {
    if (styleDepth === depth) styleDepth = undefined;
    depth--;
  });
  const onText = (text: string) => {
    if (styleDepth !== undefined) checkCss(text, "A <style> element");
  };
  parser.on("text", onText);
  parser.on("cdata", onText);
  parser.on("error", (e) => {
    throw e;
  });

  parser.write(text).close();
  if (!sawRoot) throw new Refused("The file has no <svg> element.");
}

function checkElement(tag: SaxesTagNS): void {
  const local = tag.local.toLowerCase();
  if (tag.uri === XHTML_NS)
    throw new Refused(`HTML elements such as <${tag.name}> are not allowed.`);
  if (REFUSED_ELEMENTS.has(local)) throw new Refused(`The <${tag.name}> element is not allowed.`);

  for (const attr of Object.values(tag.attributes)) {
    const name = attr.local.toLowerCase();
    // Namespace declarations are not attributes of the element.
    if (attr.prefix === "xmlns" || attr.name === "xmlns") continue;
    if (name.startsWith("on")) {
      throw new Refused(`Event handler attributes such as ${attr.name} are not allowed.`);
    }
    if (attr.prefix === "xml" && name === "base") {
      throw new Refused("xml:base is not allowed.");
    }
    if (name === "href" && !attr.value.trim().startsWith("#")) {
      throw new Refused(
        `${attr.name}="${clip(attr.value)}" refers outside the file; only local #fragment links are allowed.`,
      );
    }
    if (name === "style") {
      checkCss(attr.value, `The style attribute of <${tag.name}>`);
    } else {
      // Presentation attributes take url() too: fill="url(https://...)".
      checkUrls(attr.value, `${attr.name} on <${tag.name}>`);
    }
  }

  // <animate attributeName="href" to="javascript:..."> rewrites a link at run time.
  if (ANIMATION_ELEMENTS.has(local)) {
    const target = Object.values(tag.attributes).find((a) => a.local === "attributeName");
    if (target && /(^|:)href$/i.test(target.value.trim())) {
      throw new Refused(`<${tag.name}> may not animate ${target.value}.`);
    }
  }
}

/** CSS in a style attribute or a <style> element. */
function checkCss(css: string, where: string): void {
  // CSS escapes can spell any word (\75 rl( is url(); icons have no need for them.
  if (css.includes("\\")) throw new Refused(`${where} uses CSS escapes, which are not allowed.`);
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  if (/@import/i.test(stripped)) throw new Refused(`${where} uses @import, which is not allowed.`);
  if (/(^|[^a-z0-9_-])(-[a-z]+-)?image(-set)?\s*\(/i.test(stripped)) {
    throw new Refused(`${where} uses image(), which is not allowed.`);
  }
  if (/expression\s*\(/i.test(stripped)) throw new Refused(`${where} uses expression().`);
  checkUrls(stripped, where);
}

/** Every url(...) must be a local #fragment. */
function checkUrls(value: string, where: string): void {
  const re = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
  for (const m of value.matchAll(re)) {
    const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!target.startsWith("#")) {
      throw new Refused(
        `${where} refers to url(${clip(target)}); only local url(#fragment) references are allowed.`,
      );
    }
  }
  // A url( that the pattern above did not close is malformed; refuse rather than guess.
  const opened = value.match(/url\s*\(/gi)?.length ?? 0;
  const closed = [...value.matchAll(re)].length;
  if (opened !== closed) throw new Refused(`${where} has an unterminated url(.`);
}

function clip(s: string): string {
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

function firstLine(s: string): string {
  const line = (s.split("\n")[0] ?? s).replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}
