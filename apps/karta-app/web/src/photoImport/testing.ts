/** Test fixtures of an import (D-190). */
import { makeLayer } from "../test/utils.tsx";
import type { ImportCounts, ImportPreview, PhotoImport, PreviewCounts } from "./types.ts";

export const LAYER = makeLayer({
  title: "Trees",
  sourceType: "upload",
  primaryKey: "karta_fid",
  effectiveFeatureId: "karta_fid",
  attributes: [
    { name: "code", type: "text" },
    { name: "plot", type: "integer" },
    { name: "height", type: "double precision" },
  ],
  fields: [{ name: "code", label: "Code" }],
  attachments: { enabled: true, private: false },
});

export const IMPORTS = `/api/layers/${LAYER.id}/attachment-imports`;
export const PAGE = `/layers/${LAYER.id}/photos`;

const NONE: ImportCounts = {
  files: 0,
  added: 0,
  toAdd: 0,
  skipped: 0,
  refused: 0,
  unmatched: 0,
  unusable: 0,
  waiting: 0,
};

export const makeImport = ({
  counts,
  ...overrides
}: Partial<Omit<PhotoImport, "counts">> & {
  counts?: Partial<ImportCounts>;
} = {}): PhotoImport => ({
  id: "i1",
  status: "preview",
  filename: "trees.zip",
  size: 1000,
  field: null,
  way: null,
  progress: null,
  error: null,
  canUndo: false,
  undoUntil: null,
  createdAt: "2026-12-24T10:00:00Z",
  createdBy: null,
  finishedAt: null,
  data: "d1",
  ...overrides,
  counts: { ...NONE, ...counts },
});

export const makePreviewCounts = (counts: Partial<PreviewCounts> = {}): PreviewCounts => ({
  files: 940,
  matched: 912,
  features: 805,
  unmatched: 0,
  several: 0,
  overLimit: 0,
  existing: 0,
  repeated: 0,
  unusable: 0,
  ...counts,
});

export const makePreview = ({
  counts,
  ...overrides
}: Partial<Omit<ImportPreview, "counts">> & {
  counts?: Partial<PreviewCounts>;
} = {}): ImportPreview => ({
  field: "code",
  way: "name_has_value",
  suggested: true,
  others: [],
  numbered: null,
  fingerprint: "print-1",
  examples: [
    { path: "north/A-12_1.jpg", value: "A-12", featureId: "7", title: "Old oak" },
    { path: "B-3.jpg", value: "B-3", featureId: "9", title: null },
  ],
  ...overrides,
  counts: makePreviewCounts({ unmatched: 28, ...counts }),
});
