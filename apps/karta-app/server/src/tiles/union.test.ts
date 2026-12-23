/**
 * Property tests of the union of teams (D-166), over many generated sets of
 * teams: one more team never takes anything away, the order of teams never
 * matters, and one team reads exactly what its role read before teams.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";
import type { CachedLayer, CachedMap, CachedPermission } from "../catalog/cache.js";
import { canExport } from "../exports/access.js";
import {
  type AccessAction,
  type AccessCatalog,
  canReadMap,
  type LayerAccess,
  layerAccess,
  teamsAccess,
} from "./access.js";
import type { TileCaller } from "./types.js";

/** A small seeded generator (mulberry32), so a failure can be repeated. */
function random(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * n;
  };
}

const VALUES = ["a", "b", "c", "d"];
const eq = (value: string): RowRule => ({ attr: "v", op: "eq", value });
const RULES: RowRule[] = [
  eq("a"),
  eq("b"),
  // The same rule with its keys in another order.
  { value: "a", op: "eq", attr: "v" } as RowRule,
  { any: [eq("b"), eq("c")] },
  { attr: "v", op: "in", values: ["c", "d"] },
];

function matches(rule: RowRule, value: string): boolean {
  if ("any" in rule) return (rule.any as RowRule[]).some((r) => matches(r, value));
  const leaf = rule as { op: string; value?: unknown; values?: unknown[] };
  return leaf.op === "in" ? (leaf.values ?? []).includes(value) : leaf.value === value;
}

/** The rows an answer lets through, of one row per value and one that fits no rule. */
function rows(access: LayerAccess): string[] {
  if (!access.read) return [];
  const { rowFilter } = access;
  const all = [...VALUES, "unmatched"];
  return rowFilter === null ? all : all.filter((v) => matches(rowFilter, v));
}

const LAYER = {
  id: "layer",
  kind: "vector",
  sourceType: "upload",
  sourceSchema: "karta_data",
  sourceTable: "t",
  geometryColumn: "geom",
  srid: 4326,
  visibility: "private",
} as Partial<CachedLayer> as CachedLayer;

interface Case {
  layer: CachedLayer;
  teams: string[];
  catalog: AccessCatalog;
  via: CachedMap | undefined;
}

function generate(seed: number): Case {
  const next = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next(list.length))] as T;
  const layer = {
    ...LAYER,
    mode: pick<CachedLayer["mode"]>(["live", "live", "live", "cached", "published"]),
  };
  const count = Math.floor(next(6));
  const teams = Array.from({ length: count }, (_, i) => `team-${i}`);
  const permissionsByTeam = new Map<string, Map<string, CachedPermission>>();
  const shares = new Map<string, ReadonlySet<string>>();
  for (const team of teams) {
    if (next(1) < 0.75) {
      const rowFilter = pick<CachedPermission["rowFilter"]>([null, "invalid", ...RULES, ...RULES]);
      permissionsByTeam.set(
        team,
        new Map([
          [
            "layer",
            {
              id: `permission-${team}`,
              rowFilter,
              export: next(1) < 0.5,
              write: next(1) < 0.5,
              manage: next(1) < 0.5,
            },
          ],
        ]),
      );
    }
    if (next(1) < 0.4) shares.set(team, new Set(next(1) < 0.5 ? ["layer"] : []));
  }
  const map = {
    id: "map",
    visibility: "private",
    ownerId: null,
    teams: shares,
    layers: [{ layerId: "layer", styleId: null, visible: true, opacity: 1 }],
  } as Partial<CachedMap> as CachedMap;
  return {
    layer,
    teams,
    catalog: { mapsById: new Map([["map", map]]), permissionsByTeam },
    via: next(1) < 0.5 ? map : undefined,
  };
}

const token = (teams: string[]): TileCaller => ({
  kind: "token",
  claims: { sub: "u", teams, admin: false },
  expiresAt: new Date(8.64e15),
});
const personalKey = (teams: string[]): TileCaller => ({
  kind: "key",
  key: {
    id: "k",
    kind: "personal",
    mapId: null,
    userId: "u",
    userRole: "viewer",
    userTeamIds: teams,
    userIsAdmin: false,
    userActive: true,
    expiresAt: null,
    revokedAt: null,
  },
});

const exported = ({ layer, catalog }: Case, teams: string[]): LayerAccess => {
  const answer = canExport({ isAdmin: false, teams: teams.map((id) => ({ id })) }, layer, catalog);
  return answer.ok ? { read: true, rowFilter: answer.rule } : { read: false };
};

/** Every question the server asks about a person's teams. */
const QUESTIONS: Record<string, (c: Case, teams: string[]) => LayerAccess> = {
  "read by token": (c, teams) => layerAccess(token(teams), c.layer, c.via, c.catalog),
  "read by key": (c, teams) => layerAccess(personalKey(teams), c.layer, c.via, c.catalog),
  read: (c, teams) => teamsAccess(teams, c.layer, c.catalog, "read"),
  export: exported,
  write: (c, teams) => teamsAccess(teams, c.layer, c.catalog, "write"),
};

const CASES = Array.from({ length: 3000 }, (_, seed) => ({ seed, ...generate(seed) }));

describe("the union of teams (D-166)", () => {
  it("covers every kind of answer", () => {
    const kinds = new Set(
      CASES.map((c) => {
        const access = QUESTIONS["read by token"]?.(c, c.teams);
        if (!access?.read) return "none";
        if (access.rowFilter === null) return "whole";
        return "any" in access.rowFilter ? "joined" : "one rule";
      }),
    );
    expect([...kinds].sort()).toEqual(["joined", "none", "one rule", "whole"]);
  });

  describe.each(Object.entries(QUESTIONS))("%s", (_, ask) => {
    it("is exactly the rows each team allows alone, together", () => {
      for (const c of CASES) {
        const alone = new Set(c.teams.flatMap((team) => rows(ask(c, [team]))));
        expect(new Set(rows(ask(c, c.teams))), `seed ${c.seed}`).toEqual(alone);
      }
    });

    it("never shrinks with one more team", () => {
      for (const c of CASES) {
        for (let n = 0; n < c.teams.length; n++) {
          const more = rows(ask(c, c.teams.slice(0, n + 1)));
          const fewer = rows(ask(c, c.teams.slice(0, n)));
          expect(more, `seed ${c.seed}, team ${n}`).toEqual(expect.arrayContaining(fewer));
        }
      }
    });

    it("gives the same rule, whatever the order or repeats of teams", () => {
      for (const c of CASES) {
        const answer = JSON.stringify(ask(c, c.teams));
        const turned = [...c.teams].reverse();
        expect(rows(ask(c, turned)), `seed ${c.seed}`).toEqual(rows(ask(c, c.teams)));
        // Equal rules written differently keep one spelling, so compare sizes there.
        const size = (a: LayerAccess) => JSON.stringify(a).length;
        expect(size(ask(c, turned)), `seed ${c.seed}`).toBe(answer.length);
        expect(JSON.stringify(ask(c, [...c.teams, ...c.teams])).length).toBe(answer.length);
      }
    });

    it("gives nothing without a team", () => {
      for (const c of CASES) expect(ask(c, [])).toEqual({ read: false });
    });
  });

  it("never exports or edits a row that is not read", () => {
    for (const c of CASES) {
      const read = rows(QUESTIONS.read?.(c, c.teams) ?? { read: false });
      for (const action of ["export", "write"]) {
        const allowed = rows(QUESTIONS[action]?.(c, c.teams) ?? { read: false });
        expect(read, `seed ${c.seed}, ${action}`).toEqual(expect.arrayContaining(allowed));
      }
    }
  });

  it("opens a private map to a member of any team it is shared with, and to no one else", () => {
    for (const c of CASES) {
      const map = c.catalog.mapsById.get("map");
      if (!map) continue;
      const shared = c.teams.some((team) => map.teams.has(team));
      expect(canReadMap(token(c.teams), map)).toBe(shared);
      expect(canReadMap(personalKey(c.teams), map)).toBe(shared);
      expect(canReadMap(token([]), map)).toBe(false);
    }
  });
});

describe("one team reads what its role read in 0.3.0", () => {
  /** 0.3.0's check for a signed-in role, written out again (D-083, D-086, D-133). */
  const in030 = ({ layer, catalog, via }: Case, role: string, action: AccessAction) => {
    const permission = catalog.permissionsByTeam.get(role)?.get(layer.id);
    if (action !== "read" && permission?.[action] !== true) return { read: false };
    if (permission) {
      if (permission.rowFilter === null) return { read: true, rowFilter: null };
      return permission.rowFilter === "invalid" || layer.mode !== "live"
        ? { read: false }
        : { read: true, rowFilter: permission.rowFilter };
    }
    return action === "read" && via?.teams.get(role)?.has("layer") === true
      ? { read: true, rowFilter: null }
      : { read: false };
  };

  it("for reading, exporting and editing, with the very same rule", () => {
    for (const c of CASES) {
      for (const team of c.teams) {
        const old = in030(c, team, "read");
        expect(QUESTIONS["read by token"]?.(c, [team]), `seed ${c.seed}`).toEqual(old);
        expect(QUESTIONS["read by key"]?.(c, [team]), `seed ${c.seed}`).toEqual(old);
        for (const action of ["export", "write"] as const) {
          expect(QUESTIONS[action]?.(c, [team]), `seed ${c.seed}`).toEqual(in030(c, team, action));
        }
      }
    }
  });
});
