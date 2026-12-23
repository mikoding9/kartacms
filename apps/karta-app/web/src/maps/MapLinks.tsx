import { Fragment } from "react";
import { Link } from "wouter";
import type { MapRef } from "../api/types.ts";

/** Links to maps, separated by commas. */
export function MapLinks({ maps }: { maps: readonly MapRef[] }) {
  return maps.map((map, index) => (
    <Fragment key={map.id}>
      {index > 0 && ", "}
      <Link href={`/maps/${map.id}`} className="underline">
        {map.title}
      </Link>
    </Fragment>
  ));
}
