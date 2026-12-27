/** The Basemap drawer of the map editor (D-205): which basemap, how it looks, and the scene. */
import { CLOSED } from "@karta/job-types/map-data";
import type { BasemapLook, MapScene } from "@karta/job-types/map-page";
import { BASEMAP_GROUPS, type BasemapGroup } from "@karta/job-types/map-scene";
import { type ReactNode, useId, useRef } from "react";
import { flushSync } from "react-dom";
import { LuEye, LuEyeOff, LuRotateCcw } from "react-icons/lu";
import type { Basemap } from "../../api/types.ts";
import { optionPicture } from "../../basemaps/BasemapPicture.tsx";
import { SelectField } from "../../layers/shared.tsx";
import { Checkbox, ColorField, IconButton, Slider } from "../../ui/index.tsx";
import { basemapValue, type MapDraft } from "../draft.ts";
import { type DesignChange, merge } from "./design.ts";

const GROUP_NAMES: Record<BasemapGroup, string> = {
  land: "Land",
  water: "Water",
  roads: "Roads",
  buildings: "Buildings",
  borders: "Borders",
  names: "Names",
};
/** What a group's field shows before a colour is chosen, when the basemap's own isn't known. */
const FIRST_COLORS: Record<BasemapGroup, string> = {
  land: "#f2efe9",
  water: "#a5c8e1",
  roads: "#ffffff",
  buildings: "#d9d0c5",
  borders: "#9b8aa6",
  names: "#444444",
};

type SetPart = (change: DesignChange, what?: string) => void;
type Change<T> = { [K in keyof T]?: T[K] | undefined };

/** A part without what was taken off; undefined when nothing is left of it. */
function changed<T extends object>(part: T | undefined, change: Change<T>): T | undefined {
  const next = merge((part ?? {}) as T, change);
  return Object.keys(next).length > 0 ? next : undefined;
}

export function BasemapDrawer({
  draft,
  basemaps,
  colors,
  elevation,
  readOnly,
  onBasemap,
  onChange,
}: {
  draft: MapDraft;
  basemaps: Basemap[] | undefined;
  /** The colour each group has in the basemap that is drawn; absent until its style is there. */
  colors?: Partial<Record<BasemapGroup, string>> | undefined;
  /** The map's layers that the ground can take its heights from. */
  elevation: readonly { id: string; title: string }[];
  readOnly: boolean;
  onBasemap: (value: string) => void;
  onChange: SetPart;
}) {
  const usual = basemaps?.find((basemap) => basemap.isDefault);
  const own = draft.noBasemap
    ? undefined
    : draft.basemapId
      ? basemaps?.find((basemap) => basemap.id === draft.basemapId)
      : usual;
  const look = draft.design?.basemap;
  const setLook = (change: Change<BasemapLook>, what: string) =>
    onChange({ basemap: changed<Change<BasemapLook>>(look, change) }, `basemap:${what}`);
  return (
    <div className="space-y-6">
      <SelectField
        label="Basemap"
        disabled={readOnly}
        value={basemapValue(draft)}
        options={[
          {
            value: "",
            label: usual ? `Instance default (${usual.name})` : "Instance default",
            picture: optionPicture(usual),
          },
          ...(basemaps ?? []).map((basemap) => ({
            value: basemap.id,
            label: basemap.name,
            picture: optionPicture(basemap),
          })),
          { value: "none", label: "None" },
        ]}
        onChange={(event) => onBasemap(event.target.value)}
      />
      <BehindRow
        value={draft.design?.scene?.background}
        disabled={readOnly}
        onChange={(background) =>
          onChange({ scene: changed(draft.design?.scene, { background }) }, "scene:background")
        }
      />
      {own?.type === "vector_style" && (
        <Part
          title="Its colours"
          note="The shades within a part stay. A basemap that visitors choose instead looks as it always does."
        >
          {BASEMAP_GROUPS.map((group) => (
            <GroupRow
              key={group}
              group={group}
              value={look?.groups?.[group]}
              own={colors?.[group] ?? FIRST_COLORS[group]}
              disabled={readOnly}
              onChange={(value) =>
                setLook({ groups: changed(look?.groups, { [group]: value }) }, group)
              }
            />
          ))}
        </Part>
      )}
      {own?.type === "raster_tiles" && (
        <Part title="Its picture">
          {(
            [
              ["brightness", "Brightness", -100, 100],
              ["contrast", "Contrast", -100, 100],
              ["saturation", "Colour strength", -100, 100],
              ["hue", "Turn the colours", 0, 360],
            ] as const
          ).map(([key, label, min, max]) => (
            <Range
              key={key}
              label={label}
              value={look?.picture?.[key] ?? 0}
              min={min}
              max={max}
              unit={key === "hue" ? "°" : ""}
              disabled={readOnly}
              onChange={(value) =>
                setLook({ picture: changed(look?.picture, { [key]: value || undefined }) }, key)
              }
            />
          ))}
        </Part>
      )}
      <SceneFields
        scene={draft.design?.scene}
        elevation={elevation}
        disabled={readOnly}
        onChange={(scene, what) => onChange({ scene }, `scene:${what}`)}
      />
    </div>
  );
}

function Part({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h3 id={id} className="text-sm font-semibold text-neutral-900">
        {title}
      </h3>
      {note && <p className="text-xs text-neutral-500">{note}</p>}
      {children}
    </section>
  );
}

/** The colour behind the map (D-230): empty leaves the page's own. */
function BehindRow({
  value,
  disabled,
  onChange,
}: {
  value: string | undefined;
  disabled: boolean;
  onChange: (value: string | undefined) => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  /** Takes the colour off, and keeps the keyboard at the field that stays. */
  const remove = () => {
    // Drawn first: the field then takes its text from what is there now.
    flushSync(() => onChange(undefined));
    row.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
  };
  return (
    <div className="space-y-1">
      <div ref={row} className="flex items-end gap-1">
        <ColorField
          className="flex-1"
          label="Colour behind the map"
          value={value ?? ""}
          unset={!value}
          placeholder="Not set"
          disabled={disabled}
          onChange={onChange}
          onClear={() => onChange(undefined)}
        />
        {value && (
          <IconButton label="Remove the colour" disabled={disabled} onClick={remove}>
            <LuRotateCcw className="size-4" aria-hidden />
          </IconButton>
        )}
      </div>
      <p className="text-xs text-neutral-500">
        {!value && "Not set: the page's colour shows. "}
        Seen where the basemap doesn't cover: with no basemap, around a globe, and while the map
        loads.
      </p>
    </div>
  );
}

type GroupLook = NonNullable<NonNullable<BasemapLook["groups"]>[BasemapGroup]>;

function GroupRow({
  group,
  value,
  own,
  disabled,
  onChange,
}: {
  group: BasemapGroup;
  value: GroupLook | undefined;
  /** The group's colour as the basemap comes. */
  own: string;
  disabled: boolean;
  onChange: (value: GroupLook | undefined) => void;
}) {
  const name = GROUP_NAMES[group];
  const hidden = value?.hidden === true;
  return (
    <div className="flex items-end gap-1">
      <ColorField
        className={`flex-1 ${value?.color ? "" : "opacity-70"}`}
        label={value?.color ? name : `${name} (as it comes)`}
        value={value?.color ?? own}
        disabled={disabled || hidden}
        onChange={(color) => onChange(changed(value, { color }))}
      />
      {value?.color && (
        <IconButton
          label={`${name}: as it comes`}
          disabled={disabled}
          onClick={() => onChange(changed(value, { color: undefined }))}
        >
          <LuRotateCcw className="size-4" aria-hidden />
        </IconButton>
      )}
      <IconButton
        label={hidden ? `Show ${name.toLowerCase()}` : `Hide ${name.toLowerCase()}`}
        disabled={disabled}
        onClick={() => onChange(changed(value, { hidden: hidden ? undefined : true }))}
      >
        {hidden ? (
          <LuEyeOff className="size-4" aria-hidden />
        ) : (
          <LuEye className="size-4" aria-hidden />
        )}
      </IconButton>
    </div>
  );
}

function Range({
  label,
  value,
  min,
  max,
  step,
  unit = "",
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const text = (number: number) => `${number}${unit}`;
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-sm">
        <span id={id} className="font-medium text-neutral-800">
          {label}
        </span>
        <span className="text-neutral-600">{text(value)}</span>
      </div>
      <Slider
        aria-labelledby={id}
        value={value}
        min={min}
        max={max}
        step={step}
        valueText={text}
        disabled={disabled}
        onValueChange={onChange}
      />
    </div>
  );
}

const LIGHT = { direction: 210, height: 60, strength: 50, color: "#ffffff" };

function SceneFields({
  scene,
  elevation,
  disabled,
  onChange,
}: {
  scene: MapScene | undefined;
  elevation: readonly { id: string; title: string }[];
  disabled: boolean;
  onChange: (scene: MapScene | undefined, what: string) => void;
}) {
  const { globe, sky, light, terrain } = scene ?? {};
  const set = (change: Change<MapScene>, what = Object.keys(change).join()) =>
    onChange(changed(scene, change), what);
  // One that was taken off the map since.
  const gone = terrain && !elevation.some((layer) => layer.id === terrain.layer);
  // One that the server names to nobody who can't read it (D-223).
  const unseen = terrain?.layer === CLOSED;
  return (
    <Part title="Scene" note="Sky, light and terrain show when the map is tilted.">
      <Checkbox
        label="Globe"
        description={
          terrain
            ? "Not together with 3D terrain, which would hide the names on it."
            : "Round when zoomed out, flat when close."
        }
        checked={globe === true && !terrain}
        disabled={disabled || terrain !== undefined}
        onCheckedChange={(on) => set({ globe: on || undefined })}
      />
      <Checkbox
        label="Sky"
        checked={sky !== undefined}
        disabled={disabled}
        onCheckedChange={(on) => set({ sky: on ? {} : undefined })}
      />
      {sky && (
        <div className="space-y-3 pl-6">
          <ColorField
            label="Sky colour"
            value={sky.color ?? "#88c6fc"}
            disabled={disabled}
            onChange={(color) => set({ sky: { ...sky, color } }, "sky:color")}
          />
          <ColorField
            label="Horizon"
            value={sky.horizon ?? "#ffffff"}
            disabled={disabled}
            onChange={(horizon) => set({ sky: { ...sky, horizon } }, "sky:horizon")}
          />
          <Range
            label="Haze"
            value={sky.haze ?? 50}
            min={0}
            max={100}
            unit=" %"
            disabled={disabled}
            onChange={(haze) => set({ sky: { ...sky, haze } }, "sky:haze")}
          />
        </div>
      )}
      <Checkbox
        label="Own light"
        description="On raised buildings and shapes."
        checked={light !== undefined}
        disabled={disabled}
        onCheckedChange={(on) => set({ light: on ? {} : undefined })}
      />
      {light && (
        <div className="space-y-3 pl-6">
          {(
            [
              ["direction", "Comes from", 360, "°"],
              ["height", "Height above the horizon", 90, "°"],
              ["strength", "Strength", 100, " %"],
            ] as const
          ).map(([key, label, max, unit]) => (
            <Range
              key={key}
              label={label}
              value={light[key] ?? LIGHT[key]}
              min={0}
              max={max}
              unit={unit}
              disabled={disabled}
              onChange={(value) => set({ light: { ...light, [key]: value } }, `light:${key}`)}
            />
          ))}
          <ColorField
            label="Light colour"
            value={light.color ?? LIGHT.color}
            disabled={disabled}
            onChange={(color) => set({ light: { ...light, color } }, "light:color")}
          />
        </div>
      )}
      <SelectField
        label="3D terrain"
        description={
          elevation.length === 0
            ? "Add an elevation layer to the map first: a raster of heights in metres. It can be hidden."
            : undefined
        }
        value={terrain?.layer ?? ""}
        disabled={disabled || (elevation.length === 0 && !terrain)}
        options={[
          { value: "", label: "Flat ground" },
          ...elevation.map(({ id, title }) => ({ value: id, label: `Heights of ${title}` })),
          ...(gone
            ? [
                {
                  value: terrain.layer,
                  label: unseen
                    ? "Heights of a layer you can't see"
                    : "A layer that is not on the map",
                },
              ]
            : []),
        ]}
        onChange={(event) =>
          set({
            terrain: event.target.value ? { ...terrain, layer: event.target.value } : undefined,
          })
        }
      />
      {terrain && !unseen && (
        <Range
          label="Heights times"
          value={terrain.exaggeration ?? 1}
          min={0.5}
          max={10}
          step={0.5}
          disabled={disabled}
          onChange={(exaggeration) =>
            set({ terrain: { ...terrain, exaggeration } }, "terrain:exaggeration")
          }
        />
      )}
    </Part>
  );
}
