/**
 * A layer's style for one map (D-205), edited in the Layers drawer with the
 * layer's own style editor. There is nothing to save here: every change that
 * can be read goes into the map's draft at once, and shows on the map.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useMemo, useRef, useState } from "react";
import { LuArrowLeft, LuPalette, LuSlidersHorizontal } from "react-icons/lu";
import type { AttributeStats, Layer, StyleSpec } from "../../api/types.ts";
import { fieldViews } from "../../fields/layerFields.ts";
import { readLegendSettings } from "../../legend/derive.ts";
import type { GetImage } from "../../legend/icon.ts";
import { dataRange } from "../../raster/raster.ts";
import { LegendSection } from "../../styles/LegendSection.tsx";
import { LEGEND_KEY, withLegend } from "../../styles/legendSettings.ts";
import { BUNDLED_FONTS, geometryFamily, isNumericType, readModel } from "../../styles/model.ts";
import { RasterStyleFields } from "../../styles/RasterEditor.tsx";
import { ModeSwitch, StyleControls, useStyleDraft } from "../../styles/StyleEditor.tsx";
import { remoteSourceLayers } from "../../styles/sourceLayers.ts";
import { canonicalJson, parseSpec, prettyJson } from "../../styles/spec.ts";
import { StatsSource } from "../../styles/VisualEditor.tsx";
import { Alert, Button } from "../../ui/index.tsx";
import { sourceIdOf } from "../overlay.ts";
import { statsOf } from "./shownStats.ts";

interface Props {
  layer: Layer;
  /** The map's own style, as the draft has it. */
  spec: StyleSpec;
  map: MapLibreMap | null;
  getImage: GetImage;
  disabled: boolean;
  onChange: (spec: StyleSpec) => void;
}

export default function MapStyleEditor({
  problem,
  onClose,
  ...props
}: Props & {
  /** Why the server refused the style. */
  problem?: string | undefined;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="space-y-4">
      <Button onClick={onClose}>
        <LuArrowLeft className="size-4" aria-hidden />
        All layers
      </Button>
      <div>
        <h3
          ref={heading}
          tabIndex={-1}
          className="text-sm font-semibold text-neutral-900 outline-none"
        >
          {props.layer.title}, on this map
        </h3>
        <p className="text-xs text-neutral-500">
          Other maps and the layer itself keep their styles.
        </p>
      </div>
      {problem && <Alert title="The style is not valid">{problem}</Alert>}
      {props.layer.kind === "raster" ? <RasterFields {...props} /> : <VectorFields {...props} />}
    </div>
  );
}

/** Tells a change from outside, such as undo, from one that was made here. */
function useFollow(spec: StyleSpec, load: (spec: StyleSpec) => void) {
  const known = useRef(canonicalJson(spec));
  const latest = useRef(load);
  latest.current = load;
  const now = canonicalJson(spec);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `now` stands for the spec.
  useEffect(() => {
    if (now === known.current) return;
    known.current = now;
    latest.current(spec);
  }, [now]);
  return known;
}

function VectorFields({ layer, spec, map, getImage, disabled, onChange }: Props) {
  const family = geometryFamily(layer.geometryType);
  const sourceLayers = useMemo(() => remoteSourceLayers(layer), [layer]);
  // What the draft had when it was last read; edits are changes from it.
  const [start, setStart] = useState(spec);
  const editing = useStyleDraft({ style: { spec: start }, family, sourceLayers, layer });
  const known = useFollow(spec, (next) => {
    setStart(next);
    editing.load({ spec: next });
  });
  const { candidate, draft } = editing;
  const key = candidate && draft.edited ? canonicalJson(candidate) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the candidate.
  useEffect(() => {
    if (!candidate || key === null || key === known.current) return;
    known.current = key;
    onChange(candidate);
  }, [key]);

  const fonts = useMemo(() => {
    const listed = map?.getStyle()?.metadata as { "karta:fonts"?: string[] } | undefined;
    return listed?.["karta:fonts"]?.length ? listed["karta:fonts"] : BUNDLED_FONTS;
  }, [map]);
  // Someone who doesn't manage the layer gets no statistics of the whole table:
  // then they come from the features on the map, which are theirs to see.
  const shown = useMemo(() => {
    if (layer.canManage) return null;
    return (attribute: string, classes: number): AttributeStats | null => {
      const type = layer.attributes.find((item) => item.name === attribute)?.type;
      const source = sourceIdOf(layer.slug);
      if (!map?.getSource(source) || type === undefined) return null;
      const names = sourceLayers ?? [layer.slug];
      const features = names.flatMap((sourceLayer) =>
        map.querySourceFeatures(source, { sourceLayer }),
      );
      return statsOf(features, { name: attribute, type }, isNumericType(type), classes);
    };
  }, [layer, map, sourceLayers]);
  return (
    <StatsSource.Provider value={shown}>
      <ModeSwitch
        current={draft.mode}
        onSelect={editing.switchTo}
        visualIcon={<LuPalette className="size-4" aria-hidden />}
      />
      <StyleControls
        editing={editing}
        layer={layer}
        family={family}
        sourceLayers={sourceLayers}
        fonts={fonts}
        fields={fieldViews(layer)}
        getImage={getImage}
        disabled={disabled}
        visual={readModel(start.metadata) !== null}
        // The map's canvas draws the whole draft: there is no preview of its own to hide one on.
        canHide={false}
      />
    </StatsSource.Provider>
  );
}

function RasterFields({ layer, spec, getImage, disabled, onChange }: Props) {
  const [mode, setMode] = useState<"visual" | "json">("visual");
  const [text, setText] = useState(() => prettyJson(spec));
  const known = useFollow(spec, (next) => setText(prettyJson(next)));
  const parsed = useMemo(() => parseSpec(text), [text]);
  const dem = dataRange(layer) ?? undefined;
  const change = (next: string) => {
    setText(next);
    const read = parseSpec(next);
    if (!read.ok) return;
    known.current = canonicalJson(read.spec);
    onChange(read.spec);
  };
  const now = parsed.ok ? parsed.spec : null;
  return (
    <>
      <ModeSwitch
        current={mode}
        onSelect={setMode}
        visualIcon={<LuSlidersHorizontal className="size-4" aria-hidden />}
      />
      <RasterStyleFields
        mode={mode}
        text={text}
        parsed={parsed}
        dem={dem}
        disabled={disabled}
        onChange={change}
      />
      <LegendSection
        layers={(now ?? spec).layers}
        valueStep={dem?.encoding?.scale}
        settings={readLegendSettings((now ?? spec).metadata?.[LEGEND_KEY])}
        getImage={getImage}
        disabled={disabled || now === null}
        note={now ? undefined : "Fix the JSON to change the legend."}
        onChange={(settings) => now && change(prettyJson(withLegend(now, settings)))}
      />
    </>
  );
}
