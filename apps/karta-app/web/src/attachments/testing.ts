/** Attachments for tests. */
import type { Attachment } from "./types.ts";

export const attachment = (id: string, overrides: Partial<Attachment> = {}): Attachment => ({
  id,
  kind: "image",
  status: "ready",
  filename: `${id}.jpg`,
  caption: null,
  size: 2048,
  width: 4000,
  height: 3000,
  small: `https://s3.test/${id}-small`,
  large: `https://s3.test/${id}-large`,
  file: null,
  error: null,
  createdAt: "2026-12-24T10:00:00Z",
  createdBy: { id: "u1", name: "Ada" },
  ...overrides,
});

export const photoFile = (name: string, type = "image/jpeg", size = 10) =>
  new File(["x".repeat(size)], name, { type });
