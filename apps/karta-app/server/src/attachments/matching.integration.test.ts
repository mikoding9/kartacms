/**
 * Which feature a file of a zip belongs to (D-190), over PostgreSQL: small cases,
 * each with its rows, its files, and where every file goes. In doubt, to none.
 */
import { randomUUID } from "node:crypto";
import { sql as query } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer } from "../testing/api.js";
import { importFile } from "../testing/imports.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { countsSql, matchSql, suggestSql, type Way } from "./matching.js";

interface Case {
  /** One feature each: what the field says. Their ids are 1, 2, 3… */
  rows: (string | null)[];
  /** A path, or a path with its content (else each file has its own), or unusable. */
  files: (string | [path: string, content: string] | { unusable: string })[];
  way?: Way;
  /** By path; the feature's id where there is one. */
  expected: Record<string, string>;
  /** Attachments that are there already: the feature's id and the content. */
  there?: [fid: string, content: string][];
}

const NFD = "Zoë".normalize("NFD");

const CASES: Record<string, Case> = {
  "the name, a counter, and a folder": {
    rows: ["A-12", "B-7", "C"],
    files: ["A-12.jpg", "A-12_1.jpg", "A-12 (2).jpg", "B-7/IMG_1.jpg", "C-3.pdf", "D.jpg"],
    expected: {
      "A-12.jpg": "matched 1",
      "A-12_1.jpg": "matched 1",
      "A-12 (2).jpg": "matched 1",
      "B-7/IMG_1.jpg": "matched 2",
      "C-3.pdf": "matched 3",
      "D.jpg": "unmatched",
    },
  },
  "the whole name before the shortened one": {
    rows: ["A-12", "A"],
    files: ["A-12.jpg", "A-13.jpg"],
    expected: { "A-12.jpg": "matched 1", "A-13.jpg": "matched 2" },
  },
  "the whole name of several features, and not the shortened of one": {
    rows: ["A-12", "A-12", "A"],
    files: ["A-12.jpg", "A.jpg"],
    expected: { "A-12.jpg": "several", "A.jpg": "matched 3" },
  },
  "photos numbered in a folder for each tree, by name: none to the trees 1 to 3": {
    rows: ["1", "2", "3", "17", "18"],
    files: [
      "photos/17/1.jpg",
      "photos/17/2.jpg",
      "photos/18/3.jpg",
      "photos/18/4.jpg",
      "17/17_1.jpg",
    ],
    expected: {
      "photos/17/1.jpg": "several",
      "photos/17/2.jpg": "several",
      "photos/18/3.jpg": "several",
      "photos/18/4.jpg": "matched 5",
      "17/17_1.jpg": "matched 4",
    },
  },
  "the same, by folder": {
    way: "folder_has_value",
    rows: ["1", "2", "3", "17", "18"],
    files: ["photos/17/1.jpg", "photos/18/3.jpg", "2.jpg", "x/1.jpg"],
    expected: {
      "photos/17/1.jpg": "matched 4",
      "photos/18/3.jpg": "matched 5",
      "2.jpg": "unmatched",
      "x/1.jpg": "unmatched",
    },
  },
  "some by name, others in a folder": {
    rows: ["T-001", "T-041"],
    files: ["T-001.jpg", "T-041/IMG_a.jpg", "T-041/t-041 (2).jpg"],
    expected: {
      "T-001.jpg": "matched 1",
      "T-041/IMG_a.jpg": "matched 2",
      "T-041/t-041 (2).jpg": "matched 2",
    },
  },
  "a name of several in a clear folder, and a clear name in a folder of several": {
    rows: ["Oak", "Oak", "Park", "Elm"],
    files: ["Park/Oak.jpg", "Oak/Elm.jpg", "Oak/x.jpg", "Park/x.jpg"],
    expected: {
      "Park/Oak.jpg": "several",
      "Oak/Elm.jpg": "several",
      "Oak/x.jpg": "several",
      "Park/x.jpg": "matched 3",
    },
  },
  "a comma in a file's name, before the parts": {
    way: "field_has_name",
    rows: [
      "Tree, old.jpg",
      "old.jpg",
      "a.jpg, b.jpg",
      "in/Oak; big.jpg",
      "c.jpg;x/d.jpg",
      "e.jpg, f.jpg",
    ],
    files: [
      "Tree, old.jpg",
      "old.jpg",
      "a.jpg",
      "b.jpg",
      "Oak; big.jpg",
      "c.jpg",
      "d.jpg",
      "e.jpg, f.jpg",
      "f.jpg",
    ],
    expected: {
      "Tree, old.jpg": "matched 1",
      "old.jpg": "matched 2",
      "a.jpg": "matched 3",
      "b.jpg": "matched 3",
      "Oak; big.jpg": "matched 4",
      "c.jpg": "matched 5",
      "d.jpg": "matched 5",
      "e.jpg, f.jpg": "matched 6",
      "f.jpg": "unmatched",
    },
  },
  "the name against the folder, and the inner folder before the outer": {
    rows: ["A", "B", "C"],
    files: ["B/A.jpg", "B/C/x.jpg", "z.jpg"],
    expected: { "B/A.jpg": "several", "B/C/x.jpg": "matched 3", "z.jpg": "unmatched" },
  },
  "part of a value is not the value": {
    rows: ["A-1", "A-10", "1"],
    files: ["A-100.jpg", "A.jpg", "10.jpg", "A-1x.jpg"],
    expected: {
      "A-100.jpg": "unmatched",
      "A.jpg": "unmatched",
      "10.jpg": "unmatched",
      "A-1x.jpg": "unmatched",
    },
  },
  "case, spaces around it, and letters written in two ways": {
    rows: ["  a-12 ", "ZOË", `${NFD} 2x`, "ÄÖÜ\u00a0"],
    files: ["A-12.JPG", `${NFD}.jpg`, "Zoë 2x.jpg", "äöü.jpg"],
    expected: {
      "A-12.JPG": "matched 1",
      [`${NFD}.jpg`]: "matched 2",
      "Zoë 2x.jpg": "matched 3",
      "äöü.jpg": "matched 4",
    },
  },
  "nothing and empty text name no feature": {
    rows: [null, "", "  "],
    files: ["A.jpg", " .jpg"],
    expected: { "A.jpg": "unmatched", " .jpg": "unmatched" },
  },
  "signs that mean something to a pattern or to SQL": {
    rows: ["100%", "a_c", "it's; drop", "(x"],
    files: ["100%.jpg", "abc.jpg", "a_c.jpg", "it's; drop.jpg", "(x.jpg"],
    expected: {
      "100%.jpg": "matched 1",
      "abc.jpg": "unmatched",
      "a_c.jpg": "matched 2",
      "it's; drop.jpg": "matched 3",
      "(x.jpg": "matched 4",
    },
  },
  "two values that differ in case only are two features": {
    rows: ["Oak", "oak"],
    files: ["OAK.jpg"],
    expected: { "OAK.jpg": "several" },
  },
  "a field that lists names, with folders": {
    way: "field_has_name",
    rows: ["IMG_1.jpg", "img_2.JPG; photos/IMG_3.jpg", "C:\\x\\IMG_4.jpg,IMG_5.jpg", "IMG_6"],
    files: ["IMG_1.jpg", "a/IMG_2.jpg", "IMG_3.jpg", "IMG_4.jpg", "IMG_5.jpg", "IMG_6.jpg"],
    expected: {
      "IMG_1.jpg": "matched 1",
      "a/IMG_2.jpg": "matched 2",
      "IMG_3.jpg": "matched 2",
      "IMG_4.jpg": "matched 3",
      "IMG_5.jpg": "matched 3",
      "IMG_6.jpg": "unmatched",
    },
  },
  "a file named by two features, and twice by one": {
    way: "field_has_name",
    rows: ["a.jpg", "a.jpg;b.jpg", "c.jpg;c.jpg"],
    files: ["a.jpg", "b.jpg", "c.jpg"],
    expected: { "a.jpg": "several", "b.jpg": "matched 2", "c.jpg": "matched 3" },
  },
  "two files with the name the field says": {
    way: "field_has_name",
    rows: ["a.jpg", "b.jpg"],
    files: ["one/a.jpg", "two/a.jpg", "b.jpg"],
    expected: { "one/a.jpg": "several", "two/a.jpg": "several", "b.jpg": "matched 2" },
  },
  "more than a feature can have: none of them": {
    rows: ["A", "B"],
    files: ["A_1.jpg", "A_2.jpg", "A_3.jpg", "A_4.jpg", "B.jpg"],
    expected: {
      "A_1.jpg": "over_limit 1",
      "A_2.jpg": "over_limit 1",
      "A_3.jpg": "over_limit 1",
      "A_4.jpg": "over_limit 1",
      "B.jpg": "matched 2",
    },
  },
  "what is there counts, and is not added again": {
    rows: ["A", "B"],
    there: [
      ["1", "x"],
      ["1", "y"],
      ["2", "x"],
      ["2", "y"],
    ],
    files: [
      ["A_1.jpg", "x"],
      ["A_2.jpg", "new"],
      ["B_1.jpg", "p"],
      ["B_2.jpg", "q"],
    ],
    expected: {
      "A_1.jpg": "existing 1",
      "A_2.jpg": "matched 1",
      "B_1.jpg": "over_limit 2",
      "B_2.jpg": "over_limit 2",
    },
  },
  "the same zip again, also of a full feature": {
    rows: ["A"],
    there: [
      ["1", "x"],
      ["1", "y"],
      ["1", "z"],
    ],
    files: [
      ["A_1.jpg", "x"],
      ["A_2.jpg", "y"],
      ["A_3.jpg", "z"],
    ],
    expected: { "A_1.jpg": "existing 1", "A_2.jpg": "existing 1", "A_3.jpg": "existing 1" },
  },
  "a content twice: once for each feature": {
    rows: ["A", "B"],
    files: [
      ["A.jpg", "x"],
      ["A_1.jpg", "x"],
      ["B.jpg", "x"],
    ],
    expected: { "A.jpg": "matched 1", "A_1.jpg": "repeated 1", "B.jpg": "matched 2" },
  },
  "a file that can't be used, whatever its name": {
    rows: ["A"],
    files: [{ unusable: "A.jpg" }, "A_1.jpg"],
    expected: { "A.jpg": "unusable", "A_1.jpg": "matched 1" },
  },
};

describe.skipIf(!adminUrl)("matching the files of a zip (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  /** A layer whose `name` says these, and an import with these files. */
  async function make({ rows, files, there = [] }: Omit<Case, "expected">) {
    const layer = await addUploadLayer(testDb);
    await testDb.query("superuser", `truncate karta_data.${layer.table}`);
    await testDb.query(
      "superuser",
      `insert into karta_data.${layer.table} (karta_fid, name)
       select ord, v from unnest($1::text[]) with ordinality as u(v, ord)`,
      [rows],
    );
    const data = { sourceTable: layer.table, idColumn: "karta_fid" };
    for (const [fid, content] of there) {
      await testDb.query(
        "superuser",
        `insert into karta.attachments (layer_id, source_table, id_column, feature_id, filename,
           content_type, size, original_key, kind, status, position, content_hash)
         values ($1, $2, 'karta_fid', $3, 'a.jpg', 'image/jpeg', 9, $4, 'pdf', 'ready', 0, $5)`,
        [layer.id, layer.table, fid, randomUUID(), content],
      );
    }
    const { rows: made } = await testDb.query(
      "superuser",
      `insert into karta.attachment_imports (layer_id, source_table, id_column, filename, status)
       values ($1, $2, 'karta_fid', 'a.zip', 'preview') returning id`,
      [layer.id, layer.table],
    );
    const importId: string = made[0].id;
    for (const [n, file] of files.entries()) {
      const [path, content] =
        typeof file === "string" ? [file, file] : Array.isArray(file) ? file : [file.unusable, ""];
      const unusable = typeof file === "object" && !Array.isArray(file);
      await importFile(testDb, importId, n, path, { content, unusable });
    }
    return { layer, data, importId };
  }

  const table = (name: string) => query`karta_data.${query.identifier(name)}`;

  it.each(Object.entries(CASES))("%s", async (_name, given) => {
    const { layer, data, importId } = await make(given);
    const { rows } = await db.execute<Record<string, string | null>>(query`
      with ${matchSql({
        importId,
        layerId: layer.id,
        table: table(layer.table),
        data,
        field: "name",
        way: given.way ?? "name_has_value",
        perFeature: 3,
      })} select * from match`);
    const got = Object.fromEntries(
      rows.map((r) => [r.path, [r.outcome, r.feature_id].filter(Boolean).join(" ")]),
    );
    expect(got).toEqual(given.expected);
    // Everything that is left out says why, and says no feature where there isn't one.
    for (const row of rows) expect(row.problem !== null).toBe(row.outcome !== "matched");
  });

  it("counts every file once", async () => {
    const { layer, data, importId } = await make({
      rows: ["A", "B", "B"],
      files: ["A.jpg", "B.jpg", "C.jpg", { unusable: "D.jpg" }],
    });
    const { rows } = await db.execute(query`
      with ${matchSql({
        importId,
        layerId: layer.id,
        table: table(layer.table),
        data,
        field: "name",
        way: "name_has_value",
        perFeature: 3,
      })} select ${countsSql} as counts from match`);
    expect(rows[0]?.counts).toEqual({
      files: 4,
      matched: 1,
      features: 1,
      unmatched: 1,
      several: 1,
      overLimit: 0,
      existing: 0,
      repeated: 0,
      unusable: 1,
    });
  });

  it("suggests by the same rule", async () => {
    for (const [name, given] of Object.entries(CASES)) {
      const { layer, importId } = await make(given);
      const { rows } = await db.execute<Record<Way, number>>(
        suggestSql(importId, table(layer.table), [{ name: "name", type: "text" }]),
      );
      const way = given.way ?? "name_has_value";
      const expected = Object.values(given.expected).filter((o) => o.includes(" ")).length;
      expect(rows[0]?.[way] ?? 0, name).toBe(expected);
    }
  });
});
