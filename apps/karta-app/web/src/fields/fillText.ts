/**
 * An author's text with a feature's values in the place of `{field}` (D-206). In Markdown
 * a value is only ever text: its marks are escaped, and in an address it is encoded, so
 * that data can neither look like the author's words nor lead where they didn't.
 */
import { addressHere, safeAddress } from "@karta/job-types/map-page";
import { type FieldView, formatLine } from "./format.ts";

const FIELD = /\{([^{}]+)\}/g;

/** The fields a text names. */
export const fieldsIn = (text: string): string[] => [
  ...new Set([...text.matchAll(FIELD)].map((match) => match[1] ?? "")),
];

export function fillText(
  text: string,
  properties: Record<string, unknown> | null | undefined,
  fields: readonly FieldView[],
  markdown: boolean,
): string {
  return text.replace(FIELD, (_, name: string, at: number) => {
    const value = properties && Object.hasOwn(properties, name) ? properties[name] : null;
    if (value === null || value === undefined) return "";
    if (!markdown) {
      return formatLine(
        value,
        fields.find((field) => field.name === name),
      );
    }
    const before = text.slice(0, at).split("\n").at(-1) ?? "";
    // The whole address of a link or a picture: `[more]({website})`.
    if (/\]\(\s*<?$/.test(before) || /^\s{0,3}\[[^\]]+\]:\s*<?$/.test(before)) {
      const end = text[at + name.length + 2];
      if (end === undefined || /[)>\s]/.test(end)) {
        // Only the author's own links stay on this site or change the map's filters.
        const address = addressHere(String(value)) ? null : safeAddress(String(value).trim());
        return address ? encodeAll(encodeURI(decode(address))) : "";
      }
    }
    // A part of one.
    if (/(?:\]\(\s*<?|\]:\s*<?|<?\b(?:https?|mailto|tel):)[^\s<>)]*$/i.test(before)) {
      return encodeAll(encodeURIComponent(String(value)));
    }
    const line = formatLine(
      value,
      fields.find((field) => field.name === name),
    );
    return line.replace(/[!-/:-@[-`{-~]/g, "\\$&");
  });
}

/** What the browser leaves as it is, though it ends an address in Markdown or marks its text. */
const encodeAll = (address: string) =>
  address.replace(/[()'*~]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);

/** So that an address which is encoded already isn't twice. */
function decode(address: string): string {
  try {
    return decodeURI(address);
  } catch {
    return address;
  }
}
