/**
 * Address templates for links and images (D-188), such as
 * `https://photos.example.com/{value}.jpg`, shared by karta-app's server, the admin SPA
 * and the map viewer. It imports nothing, to keep the viewer light.
 *
 * The template is an admin's, the value is data: the value may fill in a path, a query
 * or a fragment, and must never choose the host.
 *
 * Licensed MIT, like the rest of this package.
 */

/** Browsers and Node have it; this package is compiled for neither. */
declare const URL: new (
  address: string,
) => {
  readonly href: string;
  readonly origin: string;
  readonly username: string;
  readonly password: string;
};

export const TEMPLATE_LIMITS = {
  length: 500,
  placeholders: 5,
  /** Characters of a value that goes into an address. */
  value: 1000,
} as const;

export const PLACEHOLDER = "{value}";

/** The part that says where the browser goes: scheme, user, host and port. */
const AUTHORITY = /^(https?):\/\/([^/?#\\]+)/i;

const fill = (template: string, value: string) => template.split(PLACEHOLDER).join(value);

/** Where the filled template leads; undefined when it isn't an address. */
function originOf(template: string, value: string): string | undefined {
  try {
    const url = new URL(fill(template, value));
    return url.username || url.password ? undefined : url.origin;
  } catch {
    return undefined;
  }
}

/** Why a template can't be used for this display, as a sentence; undefined when it can. */
export function templateProblem(
  template: string,
  display: "link" | "image" = "link",
): string | undefined {
  if (template.length > TEMPLATE_LIMITS.length) {
    return `The address can have at most ${TEMPLATE_LIMITS.length} characters.`;
  }
  if (/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(template))
    return "The address can't have spaces or control characters.";
  if (template.includes("\\")) return "The address can't have a backslash.";
  const parts = template.split(PLACEHOLDER);
  const count = parts.length - 1;
  if (/[{}]/.test(parts.join(""))) return `${PLACEHOLDER} is the only thing braces can hold.`;
  const [, scheme, authority = ""] = AUTHORITY.exec(template) ?? [];
  if (!scheme || (display === "image" && scheme.toLowerCase() !== "https")) {
    return display === "image"
      ? "The address of an image must start with https:// and a host."
      : "The address must start with https:// or http:// and a host.";
  }
  if (authority.includes("@")) return "The address can't have a user name or password.";
  if (authority.includes(PLACEHOLDER)) {
    return `${PLACEHOLDER} can only stand after the host, such as https://example.com/${PLACEHOLDER}.`;
  }
  if (count === 0) return `The address needs ${PLACEHOLDER} where the field's value goes.`;
  if (count > TEMPLATE_LIMITS.placeholders) {
    return `The address can have ${PLACEHOLDER} at most ${TEMPLATE_LIMITS.placeholders} times.`;
  }
  // As the browser reads it, whatever the checks above missed.
  const origin = originOf(template, "1");
  if (!origin || origin !== originOf(template, "zz")) return "The address is not a valid one.";
  return undefined;
}

/**
 * The address for a value, on the template's own host; undefined when the value gives
 * none. A template that can't be used gives none either.
 */
export function fillTemplate(template: string, value: string): string | undefined {
  if (value.trim() === "" || value === "." || value === "..") return undefined;
  if (value.length > TEMPLATE_LIMITS.value || templateProblem(template)) return undefined;
  let encoded: string;
  try {
    encoded = encodeURIComponent(value);
  } catch {
    // Half of a surrogate pair.
    return undefined;
  }
  const origin = originOf(template, encoded);
  if (!origin || origin !== originOf(template, "1")) return undefined;
  return new URL(fill(template, encoded)).href;
}
