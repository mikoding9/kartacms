/**
 * The release version (D-110): the `version` of the repository's root
 * package.json. The server sits at apps/karta-app/server in the repository and
 * in the image alike, and the image copies the root package.json, so the same
 * relative path works from src/ (dev) and dist/ (built).
 */
import { readFileSync } from "node:fs";

function readVersion(): string {
  try {
    const url = new URL("../../../../package.json", import.meta.url);
    const { version } = JSON.parse(readFileSync(url, "utf8")) as { version?: unknown };
    return typeof version === "string" && version !== "" ? version : "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
}

export const VERSION = readVersion();
