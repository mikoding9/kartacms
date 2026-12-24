/**
 * Which fields can be shown as a link, an image or Markdown (D-159, D-188, D-189),
 * shared by karta-app's server and admin SPA.
 *
 * Licensed MIT, like the rest of this package.
 */
import { PLACEHOLDER, templateProblem } from "./address-template.ts";
import { attributeKind } from "./row-rule.ts";

export type FieldDisplay = "link" | "image" | "markdown";

export interface DisplaySettings {
  display?: FieldDisplay | undefined;
  /** An address with `{value}` in it; without one, the value is the whole address. */
  template?: string | undefined;
}

/** Whether a PostgreSQL type holds whole numbers only. */
export function isWholeNumber(type: string): boolean {
  return /^(?:smallint|integer|bigint|numeric\(\d+(?:,(?:0|-\d+))?\))$/.test(
    type.toLowerCase().replaceAll(" ", ""),
  );
}

const SHOWN_AS: Record<FieldDisplay, string> = {
  link: "a link",
  image: "an image",
  markdown: "Markdown",
};

/** Why a field of this PostgreSQL type can't be shown so, as a sentence; undefined when it can. */
export function displayProblem(
  type: string,
  { display, template }: DisplaySettings,
): string | undefined {
  if (display !== "link" && display !== "image") {
    if (template !== undefined) return "Only a link or an image can have an address.";
    return display && attributeKind(type) !== "text"
      ? `It can't be shown as ${SHOWN_AS[display]}: only text can.`
      : undefined;
  }
  if (attributeKind(type) !== "text") {
    if (!isWholeNumber(type)) {
      return `It can't be shown as ${SHOWN_AS[display]}: only text can, and whole numbers.`;
    }
    if (template === undefined) {
      return `A number needs an address to be shown as ${SHOWN_AS[display]}, such as https://example.com/${PLACEHOLDER}.`;
    }
  }
  return template === undefined ? undefined : templateProblem(template, display);
}

/**
 * The settings while they suit the field's type, else none: a field can get another
 * type when its file is replaced (as formats do, D-158).
 */
export function fittingDisplay(
  type: string,
  settings: DisplaySettings,
): { display?: FieldDisplay; template?: string } {
  const { display, template } = settings;
  if (!display || displayProblem(type, settings)) return {};
  return { display, ...(template !== undefined && { template }) };
}
