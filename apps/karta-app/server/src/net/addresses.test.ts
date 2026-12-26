import { describe, expect, it } from "vitest";
import { isAllowedAddress, isMetadataAddress, parseAllowPrivate } from "./addresses.js";

describe("parseAllowPrivate (KARTA_PROXY_ALLOW_PRIVATE, D-094)", () => {
  it("is empty without a value", () => {
    for (const v of [undefined, "", " , ,  "]) {
      const list = parseAllowPrivate(v);
      expect(list.entries).toEqual([]);
      expect(list.allows("geoserver", "10.0.0.5")).toBe(false);
    }
  });

  it("parses host names, addresses and CIDRs, separated by commas or spaces", () => {
    const list = parseAllowPrivate(
      " GeoServer.Internal., 10.20.0.0/16 192.168.1.7,fd12:3456::/32\n[fd99::1] 172.16.5.0/24 ",
    );
    expect(list.entries).toEqual([
      "geoserver.internal",
      "10.20.0.0/16",
      "192.168.1.7",
      "fd12:3456::/32",
      "fd99::1",
      "172.16.5.0/24",
    ]);
  });

  it("allows whatever a listed host name resolves to, case-insensitively, and nothing else", () => {
    const list = parseAllowPrivate("geoserver.internal");
    expect(list.allows("geoserver.internal", "10.1.2.3")).toBe(true);
    expect(list.allows("GEOSERVER.internal.", "127.0.0.1")).toBe(true);
    expect(list.allows("geoserver.internal", "fd00::1")).toBe(true);
    // Exact names only: no suffix or prefix matches.
    expect(list.allows("x.geoserver.internal", "10.1.2.3")).toBe(false);
    expect(list.allows("geoserver.internal.evil.test", "10.1.2.3")).toBe(false);
    expect(list.allows("geoserver", "10.1.2.3")).toBe(false);
    // A literal IP URL is matched by ranges, never by a host name entry.
    expect(list.allows("10.1.2.3", "10.1.2.3")).toBe(false);
  });

  it("allows addresses inside a listed IPv4 range, including mapped IPv6 forms", () => {
    const list = parseAllowPrivate("10.20.0.0/16");
    expect(list.allows("any.test", "10.20.0.1")).toBe(true);
    expect(list.allows("any.test", "10.20.255.255")).toBe(true);
    expect(list.allows("any.test", "10.21.0.1")).toBe(false);
    expect(list.allows("any.test", "10.19.255.255")).toBe(false);
    expect(list.allows("any.test", "::ffff:10.20.3.4")).toBe(true);
    expect(list.allows("any.test", "::ffff:a14:304")).toBe(true);
    expect(list.allows("any.test", "64:ff9b::a14:304")).toBe(true);
    expect(list.allows("any.test", "::ffff:10.21.3.4")).toBe(false);
  });

  it("allows single addresses as /32 and /128", () => {
    const list = parseAllowPrivate("192.168.1.7, fd99::1");
    expect(list.allows("h", "192.168.1.7")).toBe(true);
    expect(list.allows("h", "192.168.1.8")).toBe(false);
    expect(list.allows("h", "fd99::1")).toBe(true);
    expect(list.allows("h", "FD99:0:0:0:0:0:0:1")).toBe(true);
    expect(list.allows("h", "fd99::2")).toBe(false);
  });

  it("allows addresses inside a listed IPv6 range", () => {
    const list = parseAllowPrivate("fd12:3456::/32");
    expect(list.allows("h", "fd12:3456::1")).toBe(true);
    expect(list.allows("h", "fd12:3456:ffff::1")).toBe(true);
    expect(list.allows("h", "fd12:3457::1")).toBe(false);
    expect(list.allows("h", "fd12:3456::1%eth0")).toBe(true);
  });

  it("never allows metadata addresses, whatever is listed", () => {
    const list = parseAllowPrivate(
      "metadata.google.internal, 169.254.0.0/16, 0.0.0.0/0, ::/0, 100.100.100.200, fd00:ec2::/32, " +
        "168.63.129.16, fd20:ce::254",
    );
    for (const a of [
      "169.254.169.254",
      "169.254.169.253",
      "169.254.170.2",
      "169.254.170.23",
      "100.100.100.200",
      "192.0.0.192",
      "fd00:ec2::254",
      "fd00:ec2::23",
      "168.63.129.16",
      "::ffff:168.63.129.16",
      "64:ff9b::a83f:8110",
      "fd20:ce::254",
      "fd20:ce:0:0:0:0:0:254%eth0",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe",
      "2002:a9fe:a9fe::",
    ]) {
      expect(list.allows("metadata.google.internal", a), a).toBe(false);
      expect(list.allows("other.test", a), a).toBe(false);
    }
    // The rest of link-local is the operator's to allow.
    expect(list.allows("other.test", "169.254.1.1")).toBe(true);
  });

  it("refuses anything that is not an address, a range or a host name", () => {
    for (const bad of [
      "10.0.0.0/33",
      "10.0.0.0/",
      "10.0.0.0/-1",
      "10.0.0.0/8/8",
      "fd00::/129",
      "not an ip/8",
      "*.internal",
      "geo_server!",
      "http://geoserver",
      "geoserver:8080",
      "127.1",
      "999.1.1.1",
      "-bad.test",
      `${"a".repeat(64)}.test`,
    ]) {
      expect(() => parseAllowPrivate(bad), bad).toThrow();
    }
  });

  it("does not echo more than the bad entry", () => {
    expect(() => parseAllowPrivate("ok.test, *.bad")).toThrow(/"\*\.bad"/);
  });
});

describe("isMetadataAddress", () => {
  it("knows the cloud metadata endpoints in every form", () => {
    for (const a of [
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "fd00:ec2::254",
      "100.100.100.200",
      "168.63.129.16",
      "fd20:ce::254",
    ]) {
      expect(isMetadataAddress(a), a).toBe(true);
      expect(isAllowedAddress(a, true), a).toBe(false);
    }
    for (const a of ["169.254.1.1", "10.0.0.1", "8.8.8.8", "168.63.129.17", "not-an-ip"]) {
      expect(isMetadataAddress(a), a).toBe(false);
    }
  });
});

describe("special IPv6 addresses", () => {
  it("refuses site-local and both documentation ranges", () => {
    for (const a of ["fec0::1", "feff:ffff::1", "3fff::1", "3fff:fff:ffff::1", "2001:db8::1"]) {
      expect(isAllowedAddress(a, false), a).toBe(false);
    }
    expect(isAllowedAddress("3fff:1000::1", false)).toBe(true);
  });

  it("judges an IPv4-translated address by its IPv4 address", () => {
    expect(isAllowedAddress("::ffff:0:10.0.0.1", false)).toBe(false);
    expect(isAllowedAddress("::ffff:0:7f00:1", false)).toBe(false);
    expect(isAllowedAddress("::ffff:0:8.8.8.8", false)).toBe(true);
    expect(isMetadataAddress("::ffff:0:169.254.169.254")).toBe(true);
    // Metadata stays refused whatever is allowed.
    expect(isAllowedAddress("::ffff:0:169.254.169.254", true)).toBe(false);
    expect(parseAllowPrivate("10.0.0.0/8").allows("h", "::ffff:0:10.1.2.3")).toBe(true);
  });
});
