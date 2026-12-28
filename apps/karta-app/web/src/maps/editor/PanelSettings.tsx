import { Collapsible } from "@base-ui/react/collapsible";
import type { PageLook, PagePanel, PanelPlace } from "@karta/job-types/map-page";
import { inSheet, isDocked, onlyInEmbeds, showsNowhere } from "@karta/job-types/map-page";
import { useId } from "react";
import { LuChevronRight } from "react-icons/lu";
import { DEFAULT_OFFSET, DEFAULT_WIDTH } from "../../page/parts.tsx";
import { Checkbox, NumberField, SelectField, TextField } from "../../ui/index.tsx";
import { type PanelChange, PLACE_NAMES } from "./design.ts";
import { IdField } from "./IdField.tsx";

/** What a panel's or a block's id is for. */
export const CSS_HINT = 'For your own CSS, as [data-id="…"].';

import { LookFields } from "./LookFields.tsx";

const PLACES = (Object.keys(PLACE_NAMES) as PanelPlace[]).map((value) => ({
  value,
  label: PLACE_NAMES[value],
}));

export function PanelSettings({
  panel,
  pageLook,
  onChange,
  idProblem,
  onRename,
  focusId,
}: {
  panel: PagePanel;
  pageLook: PageLook | undefined;
  onChange: (change: PanelChange) => void;
  /** Why the panel can't have an id; null when it can (D-230). */
  idProblem: (id: string) => string | null;
  onRename: (id: string) => void;
  /** Just renamed: the keyboard goes back to the id. */
  focusId?: boolean | undefined;
}) {
  const docked = isDocked(panel.place);
  const [x, y] = panel.offset ?? DEFAULT_OFFSET;
  const setOffset = (next: [number, number]) => onChange({ offset: next });
  const bar = panel.place === "dock-top" || panel.place === "dock-bottom";
  const auto = panel.width === "auto";
  return (
    <div className="space-y-3 border-t border-neutral-200 pt-3">
      <SelectField
        label="Place"
        value={panel.place}
        options={PLACES}
        onValueChange={(place) => onChange({ place })}
      />
      {!docked && (
        <div className="grid grid-cols-2 gap-2">
          <Labelled label="From the side">
            {(id) => (
              <NumberField
                aria-labelledby={id}
                value={x}
                min={0}
                max={600}
                step={5}
                onValueChange={(value) => value !== null && setOffset([Math.round(value), y])}
              />
            )}
          </Labelled>
          <Labelled label="From top or bottom">
            {(id) => (
              <NumberField
                aria-labelledby={id}
                value={y}
                min={0}
                max={600}
                step={5}
                onValueChange={(value) => value !== null && setOffset([x, Math.round(value)])}
              />
            )}
          </Labelled>
          <p className="col-span-2 text-xs text-neutral-500">
            Or click the panel on the page and press the arrow keys, with Shift for bigger steps.
          </p>
        </div>
      )}
      {!bar && (
        <>
          <Checkbox
            label="As wide as its content"
            checked={auto}
            onCheckedChange={(on) => onChange({ width: on ? "auto" : undefined })}
          />
          {!auto && (
            <Labelled label="Width in pixels">
              {(id) => (
                <NumberField
                  aria-labelledby={id}
                  value={typeof panel.width === "number" ? panel.width : DEFAULT_WIDTH}
                  min={80}
                  max={1000}
                  step={10}
                  onValueChange={(value) =>
                    value !== null && onChange({ width: Math.round(value) })
                  }
                />
              )}
            </Labelled>
          )}
        </>
      )}
      {!docked && (
        <Labelled label="Height at most, in % of the map">
          {(id) => (
            <NumberField
              aria-labelledby={id}
              value={panel.maxHeight ?? 100}
              min={10}
              max={100}
              step={5}
              onValueChange={(value) =>
                value !== null &&
                onChange({ maxHeight: value === 100 ? undefined : Math.round(value) })
              }
            />
          )}
        </Labelled>
      )}
      <Checkbox
        label="Background and border"
        description="Without them, the blocks stand freely on the map."
        checked={!panel.plain}
        onCheckedChange={(on) => onChange({ plain: on ? undefined : true })}
      />
      <TextField
        label="Heading"
        description="With a heading, visitors can fold the panel."
        maxLength={200}
        value={panel.heading ?? ""}
        onChange={(event) => onChange({ heading: event.target.value || undefined })}
      />
      {panel.heading && (
        <Checkbox
          label="Starts folded"
          checked={panel.folded ?? false}
          onCheckedChange={(on) => onChange({ folded: on || undefined })}
        />
      )}
      <ShowOn show={panel.show} onChange={(show) => onChange({ show })} />
      {(panel.show?.phone !== false || onlyInEmbeds(panel)) && (
        <>
          <SelectField
            label="On phones"
            value={inSheet(panel) ? "sheet" : "place"}
            options={[
              { value: "sheet", label: "In the sheet from below" },
              { value: "place", label: "At its place on the map" },
            ]}
            onValueChange={(phone) => onChange({ phone: phone === "sheet" ? "sheet" : "place" })}
          />
          {inSheet(panel) && (
            <Labelled label="Order in the sheet">
              {(id) => (
                <NumberField
                  aria-labelledby={id}
                  value={panel.phoneOrder ?? null}
                  placeholder="As in the list"
                  min={0}
                  max={100}
                  onValueChange={(value) =>
                    onChange({ phoneOrder: value === null ? undefined : Math.round(value) })
                  }
                />
              )}
            </Labelled>
          )}
        </>
      )}
      <TextField
        label="Name for yourself"
        maxLength={200}
        value={panel.name ?? ""}
        onChange={(event) => onChange({ name: event.target.value || undefined })}
      />
      <IdField
        id={panel.id}
        hint={`${CSS_HINT} You can give it a name of your own.`}
        problem={idProblem}
        onRename={onRename}
        autoFocus={focusId}
      />
      <OwnLook>
        <LookFields
          kind="panel"
          look={panel.look}
          outer={pageLook}
          onChange={(look) => onChange({ look })}
        />
      </OwnLook>
    </div>
  );
}

/** Folded: most parts look as the page does. */
export function OwnLook({ children }: { children: React.ReactNode }) {
  return (
    <Collapsible.Root className="border-t border-neutral-200 pt-3">
      <Collapsible.Trigger className="flex w-full items-center gap-1 rounded text-sm font-semibold text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600 data-panel-open:[&_svg]:rotate-90">
        <LuChevronRight className="size-4 transition-transform" aria-hidden />
        Look
      </Collapsible.Trigger>
      <Collapsible.Panel className="pt-3">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}

export function Labelled({
  label,
  children,
}: {
  label: string;
  children: (id: string) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <span id={id} className="text-sm font-medium text-neutral-800">
        {label}
      </span>
      {children(id)}
    </div>
  );
}

const SCREENS = [
  ["desktop", "Wide screens"],
  ["phone", "Phones"],
  ["embed", "Embedded in other pages"],
] as const;
type Screen = (typeof SCREENS)[number][0];

export function ShowOn({
  show = {},
  onChange,
}: {
  show: PagePanel["show"];
  onChange: (show: PagePanel["show"]) => void;
}) {
  const item = { show };
  const nowhere = showsNowhere(item);
  // A design of before with both screens off shows nowhere, whatever it leaves out: so says the box.
  const isOn = (key: Screen) => (key === "embed" && nowhere ? false : show[key] !== false);
  return (
    <fieldset className="space-y-1.5">
      <legend className="mb-1 text-sm font-medium text-neutral-800">Show on</legend>
      {SCREENS.map(([key, label]) => (
        <Checkbox
          key={key}
          label={label}
          checked={isOn(key)}
          onCheckedChange={(on) => {
            const now = (other: Screen) => (other === key ? on : isOn(other));
            const off = SCREENS.flatMap(([other]) => (now(other) ? [] : [[other, false]]));
            const next = Object.fromEntries(off) as NonNullable<PagePanel["show"]>;
            if (!now("desktop") && !now("phone") && now("embed")) next.embed = true;
            onChange(off.length > 0 ? next : undefined);
          }}
        />
      ))}
      {/* Said when it changes, too. */}
      <div role="status" className="text-xs empty:hidden">
        {nowhere && <p className="text-amber-800">It shows nowhere now. Tick where it should.</p>}
        {onlyInEmbeds(item) && (
          <p className="text-neutral-500">
            In embeds of any width, and not in this preview, which is the page itself.
          </p>
        )}
      </div>
    </fieldset>
  );
}
