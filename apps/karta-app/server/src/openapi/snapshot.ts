/**
 * The committed copies of the generated documents (D-109), in
 * apps/karta-app/server/openapi/. Their server URL is relative, so they do not
 * depend on a deployment; a served document has the deployment's URL.
 */

import { VERSION } from "../version.js";
import { buildDocument } from "./document.js";
import { API_GROUP, PUB_GROUP } from "./groups.js";

export const SNAPSHOTS = [
  { file: "admin.json", group: API_GROUP },
  { file: "pub.json", group: PUB_GROUP },
] as const;

/** The text of a committed copy: stable key order, two-space indent, final newline. */
export function snapshotText(group: (typeof SNAPSHOTS)[number]["group"]): string {
  return `${JSON.stringify(buildDocument(group, { version: VERSION, publicAppUrl: "" }), null, 2)}\n`;
}

/** The snapshot folder, from src/openapi or dist/openapi alike. */
export const SNAPSHOT_DIR = new URL("../../openapi/", import.meta.url);
