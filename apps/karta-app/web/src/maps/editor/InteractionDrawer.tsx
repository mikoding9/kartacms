/** The Interaction drawer (D-206): what a click and the pointer do, layer by layer. */
import type { LayerInteraction } from "@karta/job-types/map-page";
import { useState } from "react";
import type { MapLayerInput } from "../../api/types.ts";
import { fieldsIn } from "../../fields/fillText.ts";
import { MarkdownField } from "../../fields/MarkdownInput.tsx";
import { Checkbox, SelectField, TextField } from "../../ui/index.tsx";
import { UNSEEN_LAYER } from "../layerNames.ts";
import type { LayerInfo } from "../MapLayersPanel.tsx";

const MAX_TEXT = 20_000;

type Change = { [K in keyof LayerInteraction]?: LayerInteraction[K] | undefined };

/** Null when everything is as usual. */
function changed(before: LayerInteraction | null, change: Change): LayerInteraction | null {
  const entries = Object.entries({ ...before, ...change }).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as LayerInteraction) : null;
}

export function InteractionDrawer({
  layers,
  infoById,
  onlyHeat,
  onChange,
}: {
  /** Top first. */
  layers: readonly MapLayerInput[];
  infoById: ReadonlyMap<string, LayerInfo>;
  /** Whether a layer is drawn as a heat map and nothing else, which answers no click (D-234). */
  onlyHeat?: ((layerId: string) => boolean) | undefined;
  onChange: (layerId: string, interaction: LayerInteraction | null) => void;
}) {
  const vector = layers.filter(({ layerId }) => infoById.get(layerId)?.kind !== "raster");
  const [chosen, setChosen] = useState<string | null>(null);
  const layer = vector.find((item) => item.layerId === chosen) ?? vector[0];
  if (!layer) {
    return (
      <p className="text-sm text-neutral-700">
        This map has no layer with features to click. Add one in Layers.
      </p>
    );
  }
  const { layerId } = layer;
  const interaction = layer.interaction ?? null;
  const { click = "popup", text, hover = "none", label } = interaction ?? {};
  const info = infoById.get(layerId);
  const names = info?.attributes
    ?.map((attribute) => attribute.name)
    .filter((name) => name !== info.geometryColumn);
  const heading = popupTitleIn(names, info?.popupTitle);
  const set = (change: Change) => onChange(layerId, changed(interaction, change));
  return (
    <div className="space-y-4">
      <SelectField
        label="Layer"
        value={layerId}
        options={vector.map((item) => ({
          value: item.layerId,
          label: infoById.get(item.layerId)?.title ?? UNSEEN_LAYER,
        }))}
        onValueChange={setChosen}
      />
      {onlyHeat?.(layerId) && (
        <p className="text-sm text-amber-800">
          A heat map answers no click and no pointer. Add a drawing of the points to its style for
          that.
        </p>
      )}
      <SelectField
        label="A click on a feature"
        value={click}
        options={[
          { value: "popup", label: "Opens a popup" },
          { value: "side", label: "Opens a panel at the side" },
          { value: "none", label: "Does nothing" },
        ]}
        onValueChange={(next) =>
          set({ click: next === "popup" ? undefined : (next as LayerInteraction["click"]) })
        }
      />
      {click !== "none" && (
        <>
          <Checkbox
            label="Its own text"
            description="Otherwise it lists the fields, as the layer's settings say."
            checked={text !== undefined}
            onCheckedChange={(on) =>
              set({ text: on ? firstText(names, info?.popupTitle) : undefined })
            }
          />
          {text !== undefined && (
            <>
              <MarkdownField
                linksHere
                label="Text"
                description="You can use Markdown. {name} stands for the value of the field “name”."
                value={text}
                onChange={(next) => set({ text: next.slice(0, MAX_TEXT) })}
              />
              <Fields names={names} text={text} onAdd={(token) => set({ text: text + token })} />
            </>
          )}
        </>
      )}
      <SelectField
        label="The pointer over a feature"
        description="Only where there is a pointer: not on phones."
        value={hover}
        options={[
          { value: "none", label: "Does nothing" },
          { value: "label", label: "Shows a label" },
          { value: "highlight", label: "Highlights it" },
          { value: "both", label: "Shows a label and highlights it" },
        ]}
        onValueChange={(next) =>
          set({ hover: next === "none" ? undefined : (next as LayerInteraction["hover"]) })
        }
      />
      {(hover === "label" || hover === "both") && (
        <>
          <TextField
            label="Label"
            description={
              info?.attributes && !heading
                ? "Left empty, it is the layer's title, as in the popup: the layer has no popup title."
                : "Left empty, it is what heads the popup."
            }
            maxLength={200}
            placeholder={heading ? `{${heading}}` : info?.title}
            value={label ?? ""}
            onChange={(event) => set({ label: event.target.value || undefined })}
          />
          <Fields
            names={names}
            text={label ?? ""}
            onAdd={(token) => set({ label: ((label ?? "") + token).slice(0, 200) })}
          />
        </>
      )}
      <p className="text-xs text-neutral-500">
        Try it in the preview: here, a click always shows the fields.
      </p>
    </div>
  );
}

type Names = readonly string[] | undefined;

/** The layer's popup title, as long as the layer has that field: the viewer then heads the popup with it. */
const popupTitleIn = (names: Names, title: string | null | undefined) =>
  title && names?.includes(title) ? title : undefined;

/** Something to begin with: the popup title, or the first field that isn't Karta's own number of the row. */
const firstText = (names: Names, title: string | null | undefined) => {
  const name =
    popupTitleIn(names, title) ?? names?.find((item) => item !== "karta_fid") ?? names?.[0];
  return name ? `**{${name}}**` : "Write what the popup says.";
};

/** The layer's fields, to put into the text, and those in it that the layer lacks. */
function Fields({
  names,
  text,
  onAdd,
}: {
  names: readonly string[] | undefined;
  text: string;
  onAdd: (token: string) => void;
}) {
  if (!names) return null;
  const unknown = fieldsIn(text).filter((name) => !names.includes(name));
  return (
    <div className="space-y-1.5">
      <ul aria-label="Add a field" className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
        {names.map((name) => (
          <li key={name}>
            <button
              type="button"
              aria-label={`Add ${name}`}
              onClick={() => onAdd(`{${name}}`)}
              className="rounded border border-neutral-300 px-1.5 py-0.5 font-mono text-xs text-neutral-700 hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-primary-600"
            >
              {name}
            </button>
          </li>
        ))}
      </ul>
      {unknown.length > 0 && (
        <p role="status" className="text-xs text-amber-900">
          The layer has no field {unknown.map((name) => `“${name}”`).join(", ")}: nothing shows in{" "}
          {unknown.length === 1 ? "its" : "their"} place.
        </p>
      )}
    </div>
  );
}
