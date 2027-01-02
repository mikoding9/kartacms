import { Fragment } from "react";
import { Link } from "wouter";
import type { Job, LayerRef, QgisStyle } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Card } from "../layers/shared.tsx";

/** The worker's notes (D-282) in plain words: what is missing from a layer's style, or not the same. */
const NOTES: Record<string, string> = {
  labels: "labels",
  rules: "rule-based symbols",
  renderer: "another way of drawing the layer",
  expression: "colours from an expression",
  data_defined: "settings that follow the data",
  symbol_layers: "some of the symbols drawn on top of each other",
  symbol_type: "patterns, gradients or pictures",
  marker_shape: "marker shapes other than a circle",
  units: "sizes in map units",
  outline_opacity: "see-through outlines",
  differences: "differences other than colour",
  too_many: "more categories or classes than a style can have",
  hidden_values: "values hidden in QGIS (shown here)",
  field_missing: "a field the layer doesn't have",
  effects: "blending and effects",
  unreadable: `parts ${APP_NAME} couldn't read`,
};

/** Not a loss: the layer is seen at some zooms only, so its map may look empty at first. */
const ZOOMS = "zooms";

/** Each thing once: a newer worker may have several notes that this page doesn't know. */
const notesText = (notes: readonly string[]) =>
  [
    ...new Set(notes.map((note) => (Object.hasOwn(NOTES, note) ? NOTES[note] : "something else"))),
  ].join(", ");

function Outcome({ style }: { style: QgisStyle }) {
  const notes = notesText(style.notes.filter((note) => note !== ZOOMS));
  return style.copied ? (
    <>
      Copied.{notes && ` Left out or changed: ${notes}.`}
      {style.notes.includes(ZOOMS) && " Seen only when you zoom in or out far enough, as in QGIS."}
    </>
  ) : (
    <>
      Not copied: {APP_NAME}'s own style is used.{notes && ` Couldn't be copied: ${notes}.`}
    </>
  );
}

/**
 * What came of the styles in a GeoPackage from QGIS (D-282): the layers whose style was copied
 * whole in one line, then a row for each other one. Only layers that are still there and that
 * the person reads, by the titles they have now.
 */
export default function QgisStyles({ job, layers }: { job: Job; layers: LayerRef[] }) {
  const titles = new Map(layers.map((layer) => [layer.id, layer.title]));
  const styles = (job.result?.styles ?? []).filter((style) => titles.has(style.layer_id));
  if (styles.length === 0) return null;
  const isWhole = (style: QgisStyle) => style.copied && style.notes.length === 0;
  const whole = styles.filter(isWhole);
  const others = styles.filter((style) => !isWhole(style));
  const link = ({ layer_id }: QgisStyle) => (
    <Link href={`/layers/${layer_id}`} className="link-inline">
      {titles.get(layer_id)}
    </Link>
  );
  return (
    <Card title="Styles from QGIS" className="lg:col-span-2">
      <div className="divide-y divide-neutral-100 text-sm break-words text-neutral-900">
        {whole.length > 0 && (
          <p className="py-2">
            Copied:{" "}
            {whole.map((style, at) => (
              <Fragment key={style.layer_id}>
                {at > 0 && ", "}
                {link(style)}
              </Fragment>
            ))}
          </p>
        )}
        {others.length > 0 && (
          <ul className="divide-y divide-neutral-100">
            {others.map((style) => (
              <li key={style.layer_id} className="gap-3 py-2 sm:grid sm:grid-cols-3">
                <div className="min-w-0">{link(style)}</div>
                <p className="min-w-0 text-neutral-700 sm:col-span-2">
                  <Outcome style={style} />
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
