/** The Look drawer of the map editor (D-204): the look of the whole page, and own CSS. */
import { type MapDesign, picturesOf } from "@karta/job-types/map-page";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { lookColors } from "../../page/look.ts";
import type { OwnCss as OwnCssRead } from "../../page/ownCss.ts";
import { Collapsible, TextArea } from "../../ui/index.tsx";
import type { DesignChange } from "./design.ts";
import { LookFields } from "./LookFields.tsx";
import { LOOKS } from "./looks.ts";

const MAX_CSS = 50_000;
/** The most that is listed of what was left out. */
const MAX_LEFT = 8;

export function LookDrawer({
  design,
  onChange,
}: {
  design: MapDesign | null;
  onChange: (change: DesignChange, what?: string) => void;
}) {
  return (
    <div className="space-y-5">
      <section aria-labelledby="look-start" className="space-y-2">
        <h3 id="look-start" className="text-sm font-semibold text-neutral-900">
          Start from
        </h3>
        <div className="grid grid-cols-3 gap-2">
          {LOOKS.map(({ name, look }) => {
            const { background, text, accent } = lookColors(look);
            return (
              <button
                key={name}
                type="button"
                onClick={() => onChange({ look: Object.keys(look).length > 0 ? look : undefined })}
                className="flex items-center gap-1.5 rounded-md border border-neutral-300 px-2 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
                style={{ background, color: text }}
              >
                <span
                  aria-hidden
                  className="size-3 shrink-0 rounded-full"
                  style={{ background: accent }}
                />
                {name}
              </button>
            );
          })}
        </div>
      </section>
      <section aria-labelledby="look-own" className="space-y-3">
        <h3 id="look-own" className="text-sm font-semibold text-neutral-900">
          The whole page
        </h3>
        <p className="text-xs text-neutral-500">
          A panel or a block can look different: choose it in the Layout drawer.
        </p>
        <LookFields
          kind="page"
          look={design?.look}
          onChange={(look, what) => onChange({ look }, what)}
        />
      </section>
      <OwnCss
        css={design?.css ?? ""}
        pictures={[...picturesOf(design)].join()}
        onChange={(css) => onChange({ css }, "css")}
      />
    </div>
  );
}

const NAMES = [
  [".karta-page", "the whole page; data-screen is desktop or phone, data-embed is set in a frame"],
  [".karta-panel", "a panel; data-id is its id"],
  [".karta-panel-plain", "a panel without a background"],
  [".karta-blocks", "the blocks of a panel"],
  [".karta-block", "a block; also .karta-title, .karta-text, .karta-legend and so on"],
  [".karta-anchor, .karta-dock", "where panels stand; data-place says which place"],
  [".karta-sheet", "the sheet from below, on phones"],
  [".karta-button, .karta-tool, .karta-view", "buttons, map tools and saved views"],
  [".karta-popup, .karta-hover-label", "a feature's popup, and its label under the pointer"],
] as const;

const EXAMPLE = `.karta-panel {
  letter-spacing: 0.01em;
}`;

function OwnCss({
  css,
  pictures,
  onChange,
}: {
  css: string;
  /** The names of the page's pictures. */
  pictures: string;
  onChange: (css: string | undefined) => void;
}) {
  const read = useRead(css, pictures);
  const section = useRef<HTMLElement>(null);
  /** Goes to the rule for a part, after adding an empty one where there is none. */
  const goToRule = (name: string) => {
    const field = section.current?.querySelector("textarea");
    if (!field) return;
    field.focus();
    let inside = insideRule(field.value, name);
    if (inside < 0) {
      const { length } = field.value;
      const rule = `${field.value.trim() ? (field.value.endsWith("\n") ? "\n" : "\n\n") : ""}${name} {\n  \n}\n`;
      if (length + rule.length > MAX_CSS) return;
      field.setSelectionRange(length, length);
      // As if typed, so that the field's own undo knows it.
      if (!document.execCommand?.("insertText", false, rule)) {
        flushSync(() => onChange(field.value + rule));
      }
      inside = field.value.length - "\n}\n".length;
    }
    field.setSelectionRange(inside, inside);
  };
  return (
    <section ref={section} aria-labelledby="look-css" className="space-y-2">
      <h3 id="look-css" className="text-sm font-semibold text-neutral-900">
        Own CSS
      </h3>
      <TextArea
        label="CSS for this map's page"
        description="It reaches this page only, on every map viewer link and embed. It loads nothing from other addresses. Keep the map's attribution readable: most basemaps' licences ask for it."
        className="[&_textarea]:font-mono [&_textarea]:text-xs"
        rows={10}
        spellCheck={false}
        maxLength={MAX_CSS}
        placeholder={EXAMPLE}
        value={css}
        onChange={(event) => onChange(event.target.value || undefined)}
      />
      {read !== null && (
        <div role="status" className="space-y-1 text-xs text-neutral-600">
          <p>
            {read.rules === 0
              ? "Your browser finds no rule in this yet."
              : `Your browser reads ${read.rules} ${read.rules === 1 ? "rule" : "rules"}.`}
          </p>
          {read.left.length > 0 && (
            <>
              <p className="text-amber-900">
                Left out: own CSS can use pictures of this page and data: addresses, and nothing
                that reaches beyond the page.
              </p>
              <ul className="list-disc space-y-0.5 pl-4">
                {read.left.slice(0, MAX_LEFT).map((what) => (
                  <li key={what} className="font-mono [overflow-wrap:anywhere]">
                    {what}
                  </li>
                ))}
                {read.left.length > MAX_LEFT && <li>and {read.left.length - MAX_LEFT} more</li>}
              </ul>
            </>
          )}
        </div>
      )}
      <Collapsible
        summary="Names of the parts"
        className="border-t border-neutral-200 pt-3"
        triggerClassName="text-sm font-semibold text-neutral-900"
      >
        <p className="mb-2 text-xs text-neutral-500">
          Click a name to write a rule for it in your CSS.
        </p>
        <dl className="divide-y divide-neutral-200 rounded-md border border-neutral-200 bg-surface text-xs">
          {NAMES.map(([names, what]) => (
            <div key={names} className="space-y-1 px-2.5 py-2">
              <dt className="flex flex-wrap gap-1">
                {names.split(", ").map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => goToRule(name)}
                    className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-neutral-900 hover:bg-neutral-200 focus-visible:outline-2 focus-visible:outline-primary-600"
                  >
                    {name}
                  </button>
                ))}
              </dt>
              <dd className="text-neutral-600">{what}</dd>
            </div>
          ))}
        </dl>
      </Collapsible>
    </section>
  );
}

/** Where the first rule for exactly this part begins, inside its braces; -1 without one. */
export function insideRule(css: string, name: string): number {
  const found = new RegExp(`(?:^|[}/])\\s*\\${name}\\s*\\{[^\\S\\n]*(?:\\n[^\\S\\n]*)?`).exec(css);
  return found ? found.index + found[0].length : -1;
}

/** What the browser and Karta read in it; null for nothing to read. */
function useRead(css: string, pictures: string): OwnCssRead | null {
  const [read, setRead] = useState<OwnCssRead | null>(null);
  useEffect(() => {
    if (!css.trim()) {
      setRead(null);
      return;
    }
    let old = false;
    import("../../page/ownCss.ts").then(
      ({ readCss }) => {
        if (!old) setRead(readCss(css, new Set(pictures.split(",").filter(Boolean))));
      },
      () => {},
    );
    return () => {
      old = true;
    };
  }, [css, pictures]);
  return read;
}
