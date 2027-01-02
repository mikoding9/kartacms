/** For tests of the coordinate system field (D-281): a few systems, and choosing one. */
import { screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import type { CoordinateSystem } from "../api/types.ts";
import type { StubHandler } from "./utils.tsx";

const SYSTEMS: CoordinateSystem[] = [
  { srid: 4326, code: "EPSG:4326", name: "WGS 84" },
  { srid: 3857, code: "EPSG:3857", name: "WGS 84 / Pseudo-Mercator" },
  { srid: 32748, code: "EPSG:32748", name: "WGS 84 / UTM zone 48S" },
  { srid: 32648, code: "EPSG:32648", name: "WGS 84 / UTM zone 48N" },
];

/** `GET /api/coordinate-systems` as the server answers it. */
export const systemsList: StubHandler = ({ url }) => {
  const q = (new URL(url, "http://localhost").searchParams.get("q") ?? "").toLowerCase();
  const systems = q
    ? SYSTEMS.filter(({ name, code }) =>
        q.split(/\s+/).every((word) => `${name} ${code}`.toLowerCase().includes(word)),
      )
    : SYSTEMS.slice(0, 2);
  return { body: { systems } };
};

/** Searches `query` in the field, opened with `change` where it is a line, and takes the first result. */
export async function chooseSystem(
  events: UserEvent,
  change: (() => HTMLElement) | null,
  query: string,
) {
  if (change) await events.click(change());
  await events.type(await screen.findByRole("combobox", { name: "Coordinate system" }), query);
  await events.click(await screen.findByRole("option", { name: new RegExp(query) }));
}
