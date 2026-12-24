import { describe, expect, it } from "vitest";
import type { UserRole } from "./roles.js";
import { claimValues, createSignInClaims, mappedRole, mappedTeams } from "./sso.js";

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
  const pending = {
    subject: "s-1",
    validEmail: true,
    role: "editor" as const,
    teams: ["Forestry"],
  };

  it("shows a sign-in's claims to the request that read them, and to no other", async () => {
    const claims = createSignInClaims();
    let read = () => {};
    const wasRead = new Promise<void>((resolve) => {
      read = resolve;
    });
    const first = claims.run(async () => {
      claims.set(pending);
      read();
      await new Promise((resolve) => setTimeout(resolve, 5));
      return claims.current();
    });
    const second = claims.run(async () => {
      await wasRead;
      return claims.current();
    });
    expect(await first).toEqual(pending);
    expect(await second).toBeUndefined();
    expect(claims.run(() => claims.current())).toBeUndefined();
  });

  it("keeps nothing outside a request", () => {
    const claims = createSignInClaims();
    claims.set(pending);
    expect(claims.current()).toBeUndefined();
  });
});
