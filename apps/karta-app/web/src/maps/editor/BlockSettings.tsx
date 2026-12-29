/** What the author can set of each block of the map's page (D-203). */

import { filterTargets } from "@karta/job-types/map-data";
import type {
  BlockOf,
  MapTool,
  PageBlock,
  PageLook,
  PagePanel,
  SavedView,
} from "@karta/job-types/map-page";
import { filtersThisMap } from "@karta/job-types/map-page";
import { useId, useRef, useState } from "react";
import { LuUpload } from "react-icons/lu";
import { api } from "../../api/client.ts";
import type { Basemap } from "../../api/types.ts";
import { MarkdownField } from "../../fields/MarkdownInput.tsx";
import { ACCEPT, shrink } from "../../settings/catalogueImages.ts";
import {
  Button,
  Checkbox,
  MultiSelectField,
  NumberField,
  SelectField,
  TextField,
} from "../../ui/index.tsx";
import { roomProblem, StorageLine, useStorage } from "../../uploads/storage.tsx";
import { DataSettings } from "./DataSettings.tsx";
import type { DataSource } from "./dataSource.ts";
import { panelName } from "./design.ts";
import { IdField } from "./IdField.tsx";
import { LookFields } from "./LookFields.tsx";
import { CSS_HINT, Labelled, OwnLook, ShowOn } from "./PanelSettings.tsx";

type Change = (change: Record<string, unknown>) => void;

export interface BlockSettingsProps {
  mapId: string;
  block: PageBlock;
  panels: readonly PagePanel[];
  /** Of the panel it is in, with the page's. */
  look: PageLook;
  views: readonly SavedView[];
  layers: readonly { id: string; title: string }[];
  /** Those with rows for numbers, charts and filters. */
  sources: readonly DataSource[];
  basemaps: readonly Basemap[];
  error: string | undefined;
  onChange: Change;
  onMoveTo: (panelId: string) => void;
  /** Why the block can't have an id; null when it can (D-230). */
  idProblem: (id: string) => string | null;
  onRename: (id: string) => void;
  /** Just renamed: the keyboard goes back to the id. */
  focusId?: boolean | undefined;
}

export function BlockSettings(props: BlockSettingsProps) {
  const { block, panels, onChange, onMoveTo } = props;
  const home = panels.find((panel) => panel.blocks.includes(block));
  return (
    <div className="space-y-3">
      <Own {...props} />
      {panels.length > 1 && home && (
        <SelectField
          label="Panel"
          value={home.id}
          options={panels.map((panel) => ({ value: panel.id, label: panelName(panel) }))}
          onValueChange={onMoveTo}
        />
      )}
      {/* The server keeps a hidden block as it was, whatever is set here (D-223). */}
      {block.type !== "closed" && (
        <>
          <ShowOn show={block.show} onChange={(show) => onChange({ show })} />
          <IdField
            id={block.id}
            hint={`${
              filterTargets(block).length > 0
                ? 'For your own CSS, as [data-id="…"], and for links that filter the map, in #filter=.'
                : CSS_HINT
            } You can give it a name of your own.`}
            problem={props.idProblem}
            onRename={props.onRename}
            autoFocus={props.focusId}
          />
          <OwnLook>
            <LookFields
              kind="block"
              look={block.look}
              outer={props.look}
              onChange={(look) => onChange({ look })}
            />
          </OwnLook>
        </>
      )}
    </div>
  );
}

function Own(props: BlockSettingsProps) {
  const { block, layers, basemaps, views, error, onChange } = props;
  switch (block.type) {
    case "title":
      return (
        <>
          <OwnText
            label="Its own text"
            description="Otherwise it is the map's title."
            on={block.text !== undefined}
            onSwitch={(on) => onChange({ text: on ? "" : undefined })}
          >
            <TextField
              label="Text"
              maxLength={200}
              value={block.text ?? ""}
              onChange={(event) => onChange({ text: event.target.value })}
            />
          </OwnText>
          <SelectField
            label="Size"
            value={block.size ?? "m"}
            options={[
              { value: "s", label: "Small" },
              { value: "m", label: "Medium" },
              { value: "l", label: "Large" },
              { value: "xl", label: "Very large" },
            ]}
            onValueChange={(size) => onChange({ size })}
          />
          <Align value={block.align} onChange={onChange} />
        </>
      );
    case "text":
      return (
        <>
          <OwnText
            label="Its own text"
            description="Otherwise it is the map's description, from About."
            on={block.text !== undefined}
            onSwitch={(on) => onChange({ text: on ? "" : undefined })}
          >
            <MarkdownField
              linksHere
              label="Text"
              value={block.text ?? ""}
              onChange={(text) => onChange({ text: text.slice(0, 20_000) })}
            />
          </OwnText>
          <Heading block={block} onChange={onChange} />
          <Align value={block.align} onChange={onChange} />
        </>
      );
    case "picture":
      return <PictureSettings {...props} block={block} />;
    case "button":
      return (
        <>
          <TextField
            label="Label"
            maxLength={200}
            value={block.label}
            onChange={(event) => onChange({ label: event.target.value })}
          />
          <SelectField
            label="What it does"
            value={block.action.type}
            options={[
              { value: "link", label: "Open an address" },
              { value: "fit", label: "Back to the opening view" },
              { value: "view", label: "Go to a saved view" },
            ]}
            onValueChange={(type) =>
              onChange({
                action:
                  type === "link"
                    ? { type, href: "" }
                    : type === "view"
                      ? { type, view: views[0]?.id ?? "" }
                      : { type },
              })
            }
          />
          {block.action.type === "link" && (
            <>
              <TextField
                label="Address"
                placeholder="https://"
                maxLength={2000}
                error={error}
                value={block.action.href}
                onChange={(event) =>
                  onChange({ action: { ...block.action, href: event.target.value } })
                }
              />
              {!filtersThisMap(block.action.href) && (
                <Checkbox
                  label="In a new tab"
                  checked={block.action.newTab !== false}
                  onCheckedChange={(on) =>
                    onChange({ action: { ...block.action, newTab: on ? undefined : false } })
                  }
                />
              )}
            </>
          )}
          {block.action.type === "view" &&
            (views.length === 0 ? (
              <p className="text-xs text-neutral-500">
                There is no saved view yet: save one in the View drawer.
              </p>
            ) : (
              <SelectField
                label="Saved view"
                value={block.action.view}
                options={views.map(({ id, name }) => ({ value: id, label: name }))}
                onValueChange={(view) => onChange({ action: { type: "view", view } })}
              />
            ))}
          <SelectField
            label="Style"
            value={block.variant ?? "filled"}
            options={[
              { value: "filled", label: "Filled" },
              { value: "outline", label: "Outline" },
              { value: "link", label: "As a link" },
            ]}
            onValueChange={(variant) => onChange({ variant })}
          />
          <Checkbox
            label="As wide as the panel"
            checked={block.wide ?? false}
            onCheckedChange={(on) => onChange({ wide: on || undefined })}
          />
        </>
      );
    case "layers":
      return (
        <>
          <Heading block={block} onChange={onChange} />
          <Only block={block} layers={layers} onChange={onChange} />
          <Checkbox
            label="Visitors can show and hide layers"
            checked={block.switches !== false}
            onCheckedChange={(on) => onChange({ switches: on ? undefined : false })}
          />
          <Checkbox
            label="With their legends"
            checked={block.legend !== false}
            onCheckedChange={(on) => onChange({ legend: on ? undefined : false })}
          />
        </>
      );
    case "legend":
      return (
        <>
          <Heading block={block} onChange={onChange} />
          <Only block={block} layers={layers} onChange={onChange} />
        </>
      );
    case "search":
      return (
        <TextField
          label="Text in the empty box"
          description="The box shows when a layer of the map can be searched, which is set in the layer's settings, or when this Karta can search places."
          maxLength={200}
          placeholder="Search features and places"
          value={block.placeholder ?? ""}
          onChange={(event) => onChange({ placeholder: event.target.value || undefined })}
        />
      );
    case "basemaps":
      return (
        <>
          <TextField
            label="Heading"
            maxLength={200}
            value={block.heading ?? ""}
            onChange={(event) => onChange({ heading: event.target.value || undefined })}
          />
          <MultiSelectField
            label="Basemaps to choose from"
            description="The map's own is always one of them. With no other, nothing shows."
            value={block.basemaps}
            options={basemaps.map(({ id, name }) => ({ value: id, label: name }))}
            onValueChange={(next) => onChange({ basemaps: next.slice(0, 20) })}
          />
        </>
      );
    case "views":
      return (
        <>
          <TextField
            label="Heading"
            maxLength={200}
            value={block.heading ?? ""}
            onChange={(event) => onChange({ heading: event.target.value || undefined })}
          />
          {views.length === 0 && (
            <p className="text-xs text-neutral-500">
              There is no saved view yet: save one in the View drawer.
            </p>
          )}
          <Only
            block={block}
            what="views"
            layers={views.map(({ id, name }) => ({ id, title: name }))}
            onChange={onChange}
          />
          <SelectField
            label="Direction"
            value={block.direction ?? "column"}
            options={[
              { value: "column", label: "One below the other" },
              { value: "row", label: "Side by side" },
            ]}
            onValueChange={(direction) => onChange({ direction })}
          />
        </>
      );
    case "tools":
      return <ToolSettings block={block} onChange={onChange} />;
    case "scale":
      return (
        <SelectField
          label="Unit"
          value={block.unit ?? "metric"}
          options={[
            { value: "metric", label: "Metres and kilometres" },
            { value: "imperial", label: "Feet and miles" },
          ]}
          onValueChange={(unit) => onChange({ unit })}
        />
      );
    case "number":
    case "chart":
    case "filter":
      return <DataSettings block={block} sources={props.sources} onChange={onChange} />;
    case "closed":
      return (
        <p className="text-sm text-neutral-700">
          This block is about a layer you can't see. It stays as it is when you save, and you can
          move it or take it off.
        </p>
      );
    case "divider":
      return (
        <>
          <Checkbox
            label="With a line"
            checked={block.line !== false}
            onCheckedChange={(on) => onChange({ line: on ? undefined : false })}
          />
          <Labelled label="Space in pixels">
            {(id) => (
              <NumberField
                aria-labelledby={id}
                value={block.space ?? null}
                placeholder="As usual"
                min={0}
                max={200}
                step={4}
                onValueChange={(space) =>
                  onChange({ space: space === null ? undefined : Math.round(space) })
                }
              />
            )}
          </Labelled>
        </>
      );
  }
}

function OwnText({
  label,
  description,
  on,
  onSwitch,
  children,
}: {
  label: string;
  description: string;
  on: boolean;
  onSwitch: (on: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <>
      <Checkbox label={label} description={description} checked={on} onCheckedChange={onSwitch} />
      {on && children}
    </>
  );
}

function Align({
  value = "start",
  onChange,
}: {
  value: "start" | "center" | "end" | undefined;
  onChange: Change;
}) {
  return (
    <SelectField
      label="Line up"
      value={value}
      options={[
        { value: "start", label: "Left" },
        { value: "center", label: "Centre" },
        { value: "end", label: "Right" },
      ]}
      onValueChange={(align) => onChange({ align: align === "start" ? undefined : align })}
    />
  );
}

function Heading({
  block,
  onChange,
}: {
  block: BlockOf<"text" | "layers" | "legend">;
  onChange: Change;
}) {
  return (
    <>
      <TextField
        label="Heading"
        description="With a heading, visitors can fold the block."
        maxLength={200}
        value={block.heading ?? ""}
        onChange={(event) => onChange({ heading: event.target.value || undefined })}
      />
      {block.heading && (
        <Checkbox
          label="Starts folded"
          checked={block.folded ?? false}
          onCheckedChange={(on) => onChange({ folded: on || undefined })}
        />
      )}
    </>
  );
}

function Only({
  block,
  what = "layers",
  layers,
  onChange,
}: {
  block: BlockOf<"layers" | "legend" | "views">;
  what?: "layers" | "views";
  layers: readonly { id: string; title: string }[];
  onChange: Change;
}) {
  return (
    <>
      <Checkbox
        label={`All ${what}`}
        checked={block.only === undefined}
        onCheckedChange={(all) =>
          onChange({ only: all ? undefined : layers.map((layer) => layer.id) })
        }
      />
      {block.only && (
        <MultiSelectField
          label={what === "views" ? "Views" : "Layers"}
          value={block.only}
          options={layers.map(({ id, title }) => ({ value: id, label: title }))}
          onValueChange={(only) => onChange({ only })}
        />
      )}
    </>
  );
}

const TOOL_NAMES: Record<MapTool, string> = {
  zoom: "Zoom in and out",
  compass: "Point north",
  fit: "Back to the opening view",
  locate: "Show where I am",
  fullscreen: "Full screen",
  distance: "Measure distance",
  area: "Measure area",
  download: "Download as a picture",
};

function ToolSettings({ block, onChange }: { block: BlockOf<"tools">; onChange: Change }) {
  return (
    <>
      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-sm font-medium text-neutral-800">Tools</legend>
        {(Object.keys(TOOL_NAMES) as MapTool[]).map((tool) => (
          <Checkbox
            key={tool}
            label={TOOL_NAMES[tool]}
            checked={block.tools.includes(tool)}
            onCheckedChange={(on) =>
              onChange({
                tools: on ? [...block.tools, tool] : block.tools.filter((item) => item !== tool),
              })
            }
          />
        ))}
        <p className="text-xs text-neutral-500">
          They stand in the order you choose them. An embedding page may forbid the location.
        </p>
      </fieldset>
      <SelectField
        label="Direction"
        value={block.direction ?? "column"}
        options={[
          { value: "column", label: "One below the other" },
          { value: "row", label: "Side by side" },
        ]}
        onValueChange={(direction) => onChange({ direction })}
      />
    </>
  );
}

function PictureSettings({
  mapId,
  block,
  error,
  onChange,
}: BlockSettingsProps & { block: BlockOf<"picture"> }) {
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const latest = useRef(onChange);
  latest.current = onChange;
  const { storage, admin, reload: reloadStorage, fresh: freshStorage } = useStorage();

  async function send(file: File) {
    setBusy(true);
    setFailed(null);
    try {
      const path = `/api/maps/${encodeURIComponent(mapId)}/images`;
      const body = await shrink(file, "page");
      // What is sent is the smaller picture, so that is what must fit; asked just now.
      const sent = { name: file.name, size: body.size };
      const tooMuch = roomProblem(sent, await freshStorage(), { admin, shrunk: true });
      if (tooMuch) {
        setFailed(tooMuch);
        return;
      }
      const { image } = await api<{ image: string }>(path, { method: "POST", body });
      latest.current({ image });
      reloadStorage();
    } catch (problem) {
      setFailed(problem instanceof Error ? problem.message : "The picture could not be sent.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="space-y-1">
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void send(file);
          }}
        />
        <Button
          className="w-full"
          busy={busy}
          aria-describedby={failed ? errorId : undefined}
          onClick={() => input.current?.click()}
        >
          {!busy && <LuUpload className="size-4" aria-hidden />}
          {block.image ? "Choose another picture" : "Choose a picture"}
        </Button>
        {failed && (
          <p id={errorId} role="alert" className="text-xs text-red-600">
            {failed}
          </p>
        )}
        <StorageLine storage={storage} />
      </div>
      <TextField
        label="What it shows"
        description="For people who can't see it. Leave it empty when it is only decoration."
        maxLength={200}
        value={block.alt ?? ""}
        onChange={(event) => onChange({ alt: event.target.value || undefined })}
      />
      <Labelled label="Height at most, in pixels">
        {(id) => (
          <NumberField
            aria-labelledby={id}
            value={block.height ?? null}
            placeholder="As it is"
            min={16}
            max={600}
            step={8}
            onValueChange={(height) =>
              onChange({ height: height === null ? undefined : Math.round(height) })
            }
          />
        )}
      </Labelled>
      <TextField
        label="Leads to"
        placeholder="https://"
        maxLength={2000}
        error={error}
        value={block.href ?? ""}
        onChange={(event) => onChange({ href: event.target.value || undefined })}
      />
      <Align value={block.align} onChange={onChange} />
    </>
  );
}
