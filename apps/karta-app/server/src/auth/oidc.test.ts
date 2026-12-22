import { describe, expect, it } from "vitest";
import { claimValues, createSignInClaims, mappedRole } from "./oidc.js";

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
      ["admins", "Admin"],
      ["team", "Editor"],
    ] as [string, string][],
  };

  it("takes the first mapped group in the mapping's order", () => {
    expect(mappedRole({ groups: ["team", "admins"] }, mapping)).toBe("Admin");
    expect(mappedRole({ groups: ["team"] }, mapping)).toBe("Editor");
    expect(mappedRole({ groups: ["other"] }, mapping)).toBeUndefined();
    expect(mappedRole({}, mapping)).toBeUndefined();
  });
});

describe("createSignInClaims", () => {
  it("keeps a sign-in's claims by email, case-insensitively, until taken", () => {
    const claims = createSignInClaims();
    claims.set("Ada@Example.org", "Editor");
    expect(claims.peek("ada@example.org")?.role).toBe("Editor");
    expect(claims.take("ADA@example.org")?.role).toBe("Editor");
    expect(claims.take("ada@example.org")).toBeUndefined();
  });

  it("forgets claims after two minutes", () => {
    let now = 0;
    const claims = createSignInClaims(() => now);
    claims.set("a@b", null);
    now = 119_000;
    expect(claims.peek("a@b")).toMatchObject({ role: null });
    now = 120_000;
    expect(claims.take("a@b")).toBeUndefined();
  });
});
