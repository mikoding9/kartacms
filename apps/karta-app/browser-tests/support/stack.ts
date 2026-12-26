/** Where the stack of scripts/browser-tests-stack.sh is, and who its admin is. */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../../../../.browser-tests", import.meta.url));

export const RESULTS = `${DIR}/results`;
/** The admin's session, made once by sign-in.setup.ts. */
export const ADMIN_STATE = `${DIR}/admin.json`;

/** A setting from the environment, else from the .env that the script wrote. */
function setting(name: string): string {
  const fromEnv = process.env[name];
  if (fromEnv) return fromEnv;
  const file = `${DIR}/.env`;
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const value = new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1];
  if (!value) throw new Error(`${name} is not set. Run scripts/browser-tests-stack.sh up first.`);
  return value;
}

export const APP_URL = setting("KARTA_PUBLIC_APP_URL");
export const STORAGE_URL = setting("KARTA_PUBLIC_STORAGE_URL");
export const ADMIN = {
  email: setting("KARTA_ADMIN_EMAIL"),
  password: setting("KARTA_ADMIN_PASSWORD"),
};
