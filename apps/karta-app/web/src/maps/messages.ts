/** Plain messages for what the server refuses when someone changes a map (D-170). */
import { ApiError } from "../api/client.ts";

const MESSAGES: Record<string, string> = {
  make_public_required:
    "Every layer on a public map must be public, or managed by a team of yours that may make layers public. Take the other layers off the map, or ask an admin.",
  row_rule_admin_only:
    "A layer on this map has a row rule, which a public map would bypass. Take the layer off the map, or ask an admin.",
};

export const mapMessage = (error: unknown): string =>
  error instanceof ApiError
    ? (MESSAGES[error.code] ?? error.message)
    : "Something went wrong. Try again.";
