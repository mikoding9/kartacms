import { expect, it, vi } from "vitest";
import { expectDocumented } from "../testing/openapi.js";
import { coordinateSystemRoutes } from "./coordinate-systems.js";

const WGS84 = { srid: 4326, code: "EPSG:4326", name: "WGS 84" };

it("searches coordinate systems (D-281)", async () => {
  const find = vi.fn(async () => [WGS84]);
  const routes = coordinateSystemRoutes(find);
  const res = await routes.request("/coordinate-systems");
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({ systems: [WGS84] });
  expectDocumented("searchCoordinateSystems", 200, body);
  await routes.request("/coordinate-systems?q=%20utm%2048s&limit=50");
  expect(find.mock.calls).toEqual([
    ["", 20],
    ["utm 48s", 50],
  ]);

  for (const query of ["limit=0", "limit=51", `q=${"a".repeat(101)}`, "page=2"]) {
    const refused = await routes.request(`/coordinate-systems?${query}`);
    expect(refused.status, query).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_query" });
  }
  expect(find).toHaveBeenCalledTimes(2);
  expect((await coordinateSystemRoutes(undefined).request("/coordinate-systems")).status).toBe(503);
});
