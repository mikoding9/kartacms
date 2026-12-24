import { describe, expect, it } from "vitest";
import { attachmentProblem, attachmentType } from "./files.ts";
import { photoFile } from "./testing.ts";

const LIMITS = { maxBytes: 100, perFeature: 3 };

describe("attachmentProblem", () => {
  it("takes photos and PDFs, by the name where the browser knows no type", () => {
    for (const file of [
      photoFile("a.jpg"),
      photoFile("a.PNG", ""),
      photoFile("a.webp", "image/webp"),
      photoFile("a.jpg", "image/jpg"),
      photoFile("a", "application/pdf"),
    ]) {
      expect(attachmentProblem(file, LIMITS), file.name).toBeNull();
    }
    expect(attachmentType(photoFile("a.PDF", ""))).toBe("application/pdf");
  });

  it("says why a file can't be added", () => {
    expect(attachmentProblem(photoFile("a.HEIC", ""), LIMITS)).toMatch(/Save the photo as JPEG/);
    expect(attachmentProblem(photoFile("a", "image/avif"), LIMITS)).toMatch(/as JPEG/);
    expect(attachmentProblem(photoFile("a.svg", "image/svg+xml"), LIMITS)).toMatch(/Only photos/);
    // The type decides, not a name that says otherwise.
    expect(attachmentProblem(photoFile("a.jpg", "text/html"), LIMITS)).toMatch(/Only photos/);
    expect(attachmentProblem(photoFile("a.jpg", "image/jpeg", 0), LIMITS)).toMatch(/empty/);
    expect(attachmentProblem(photoFile("a.jpg", "image/jpeg", 101), LIMITS)).toMatch(/100 B/);
    expect(attachmentProblem(photoFile("a.jpg", "image/jpeg", 101), undefined)).toBeNull();
  });
});
