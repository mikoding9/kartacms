/**
 * The layers of a map with their checkboxes and legends, for the visitor's page:
 * its usual panel, and the Layers block of a designed page (D-203).
 */
import { type ReactNode, useId, useState } from "react";
import { LuChevronDown, LuChevronUp } from "react-icons/lu";
import { inlineSymbols } from "../legend/derive.ts";
import type { GetImage } from "../legend/icon.ts";
import { LegendView, Swatch } from "../legend/Legend.tsx";
import type { Legend } from "../legend/types.ts";
import type { LayerGroupEntry, ViewerLayer } from "../viewer/style.ts";

/** Longer legends are cut, with a button for the rest. */
export const LEGEND_ROWS = 12;

const checkbox =
  "mt-[3px] size-3.5 shrink-0 accent-primary-600 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-600";

export interface LayerSwitcherProps {
  /** Top first. */
  list: readonly (ViewerLayer | LayerGroupEntry)[];
  visible: Record<string, boolean>;
  legends: ReadonlyMap<string, Legend | null>;
  getImage: GetImage;
  onToggle: (layers: readonly ViewerLayer[], visible: boolean) => void;
  /** Without them, the list only says what is on the map. */
  switches?: boolean | undefined;
  /** With the legends. */
  legend?: boolean | undefined;
}

export function LayerSwitcher({
  list,
  visible,
  legends,
  getImage,
  onToggle,
  switches = true,
  legend: withLegend = true,
}: LayerSwitcherProps) {
  const layerRow = (layer: ViewerLayer) => {
    const shown = visible[layer.layerId] !== false;
    const legend = (withLegend && legends.get(layer.layerId)) || null;
    const inline = legend && inlineSymbols(legend);
    const Row = switches ? "label" : "div";
    return (
      <div key={layer.layerId} className="karta-layer" data-layer={layer.slug}>
        <Row
          className={`flex items-start gap-1.5 py-0.5 pointer-coarse:py-1.5 text-sm ${switches ? "cursor-pointer" : ""} ${shown || switches ? "" : "opacity-50"}`}
        >
          {switches && (
            <input
              type="checkbox"
              className={checkbox}
              checked={shown}
              onChange={(event) => onToggle([layer], event.target.checked)}
            />
          )}
          {inline && (
            <span className="mt-0.5 flex shrink-0">
              <Swatch symbols={inline} getImage={getImage} />
            </span>
          )}
          <span className="min-w-0 [overflow-wrap:anywhere]">{layer.title}</span>
        </Row>
        {legend && !inline && shown && (
          <div className={`mt-0.5 mb-1.5 ${switches ? "pl-5" : ""}`}>
            <LegendView legend={legend} getImage={getImage} limit={LEGEND_ROWS} />
          </div>
        )}
      </div>
    );
  };
  return list.map((entry) =>
    "layers" in entry ? (
      <LayerGroup
        key={entry.group.id}
        entry={entry}
        visible={visible}
        onToggle={onToggle}
        switches={switches}
      >
        {entry.layers.map(layerRow)}
      </LayerGroup>
    ) : (
      layerRow(entry)
    ),
  );
}

/** Opens and closes a part of a panel. The name stays; `aria-expanded` says the state. */
export function SectionButton({
  label,
  open,
  controls,
  onToggle,
}: {
  label: string;
  open: boolean;
  controls: string;
  onToggle: () => void;
}) {
  const Chevron = open ? LuChevronUp : LuChevronDown;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className="karta-section flex w-full items-center justify-between rounded-md py-1 pr-1 text-left text-xs font-medium text-neutral-600 hover:text-neutral-900 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary-600"
    >
      {label}
      <Chevron className="size-3.5 shrink-0" aria-hidden />
    </button>
  );
}

/**
 * A group's heading (D-174): its checkbox shows or hides all its layers, mixed
 * while only some show, and its button folds them away. Folding hides nothing on
 * the map.
 */
function LayerGroup({
  entry: { group, layers },
  visible,
  onToggle,
  switches,
  children,
}: {
  entry: LayerGroupEntry;
  visible: Record<string, boolean>;
  onToggle: (layers: readonly ViewerLayer[], visible: boolean) => void;
  switches: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(!group.folded);
  const count = layers.filter((layer) => visible[layer.layerId] !== false).length;
  const mixed = count > 0 && count < layers.length;
  const Row = switches ? "label" : "div";
  return (
    // A fieldset grows with its content unless told not to, which pushed the
    // legends and the fold button out of the panel.
    <fieldset className="karta-layer-group min-w-0">
      <legend className="sr-only">{group.title}</legend>
      <div className="flex items-start gap-1">
        <Row
          className={`flex min-w-0 flex-1 items-start gap-1.5 py-0.5 pointer-coarse:py-1.5 text-sm font-medium ${switches ? "cursor-pointer" : ""}`}
        >
          {switches && (
            <input
              type="checkbox"
              className={checkbox}
              ref={(input) => {
                // Only a property: HTML has no attribute for the mixed state.
                if (input) input.indeterminate = mixed;
              }}
              checked={count === layers.length}
              // From mixed, a click shows them all.
              onChange={(event) => onToggle(layers, event.target.checked)}
            />
          )}
          <span className="min-w-0 [overflow-wrap:anywhere]">{group.title}</span>
        </Row>
        <button
          type="button"
          aria-label={`Layers in ${group.title}`}
          aria-expanded={open}
          aria-controls={`${id}-group`}
          onClick={() => setOpen((value) => !value)}
          className="shrink-0 rounded-md px-1 py-[5px] pointer-coarse:py-[9px] text-neutral-600 hover:text-neutral-900 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary-600"
        >
          {open ? (
            <LuChevronUp className="size-3.5" aria-hidden />
          ) : (
            <LuChevronDown className="size-3.5" aria-hidden />
          )}
        </button>
      </div>
      <div id={`${id}-group`} hidden={!open} className={switches ? "pl-5" : "pl-3"}>
        {children}
      </div>
    </fieldset>
  );
}
