import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { APIRoute } from "astro";

// Read from the brand folder at build time, so there is one copy of the picture.
const FILE = resolve(process.cwd(), "../../docs/brand/png/social-preview.png");

export const GET: APIRoute = async () =>
  new Response(new Uint8Array(await readFile(FILE)), {
    headers: { "Content-Type": "image/png" },
  });
