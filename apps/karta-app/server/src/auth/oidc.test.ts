import { describe, expect, it } from "vitest";
import { claimValues, createSignInClaims, mappedRole, mappedTeams } from "./oidc.js";
import type { UserRole } from "./roles.js";

describe("claimValues", () => {
  const claims = {
    groups: ["a", "b", 3],
    role: "solo",
    realm_access: { roles: ["gis-team"] },
    nested: [{ roles: ["x"] }],
  };

  it("reads a string or an array's strings at a dotted path", () => {
    expect(claimValues(claims, "groups")).toEqual(["a", "b"]);
    expect(claimValues(claims, "role")).toEqual(["solo"]);
    expect(claimValues(claims, "realm_access.roles")).toEqual(["gis-team"]);
  });

  it("finds nothing where the path does not lead to strings", () => {
    expect(claimValues(claims, "missing")).toEqual([]);
    expect(claimValues(claims, "realm_access")).toEqual([]);
    expect(claimValues(claims, "nested.roles")).toEqual([]);
    expect(claimValues(claims, "role.length")).toEqual([]);
  });
});

describe("mappedRole", () => {
  const mapping = {
    claim: "groups",
    map: [
      ["admins", "admin"],
      ["team", "editor"],
    ] as [string, UserRole][],
  };

  it("takes the first mapped group in the mapping's order", () => {
    expect(mappedRole({ groups: ["team", "admins"] }, mapping)).toBe("admin");
    expect(mappedRole({ groups: ["team"] }, mapping)).toBe("editor");
    expect(mappedRole({ groups: ["other"] }, mapping)).toBeUndefined();
    expect(mappedRole({}, mapping)).toBeUndefined();
  });
});

describe("mappedTeams", () => {
  const mapping = {
    claim: "groups",
    map: [
      ["forest", "Forestry"],
      ["trees", "Forestry"],
      ["roads", "Roads"],
    ] as [string, string][],
  };

  it("takes every mapped group, each team once", () => {
    expect(mappedTeams({ groups: ["roads", "trees", "forest", "x"] }, mapping)).toEqual([
      "Forestry",
      "Roads",
    ]);
    expect(mappedTeams({ groups: ["x"] }, mapping)).toEqual([]);
    expect(mappedTeams({}, mapping)).toEqual([]);
  });
});

describe("createSignInClaims", () => {
  it("keeps a sign-in's claims by email, case-insensitively, until taken", () => {
    const claims = createSignInClaims();
    claims.set("Ada@Example.org", { role: "editor", teams: ["Forestry"] });
    expect(claims.peek("ada@example.org")?.role).toBe("editor");
    expect(claims.take("ADA@example.org")).toMatchObject({
      role: "editor",
      teams: ["Forestry"],
    });
    expect(claims.take("ada@example.org")).toBeUndefined();
  });

  it("forgets claims after two minutes", () => {
    let now = 0;
    const claims = createSignInClaims(() => now);
    claims.set("a@b", { role: null, teams: undefined });
    now = 119_000;
    expect(claims.peek("a@b")).toMatchObject({ role: null });
    now = 120_000;
    expect(claims.take("a@b")).toBeUndefined();
  });
});
