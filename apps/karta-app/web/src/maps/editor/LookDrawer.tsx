/** The Look drawer of the map editor (D-204): the look of the whole page, and own CSS. */
import type { MapDesign } from "@karta/job-types/map-page";
import { useEffect, useState } from "react";
import { lookColors } from "../../page/look.ts";
import { Button, TextArea } from "../../ui/index.tsx";
import type { DesignChange } from "./design.ts";
import { LookFields } from "./LookFields.tsx";
import { LOOKS } from "./looks.ts";

const MAX_CSS = 50_000;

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
      <OwnCss css={design?.css ?? ""} onChange={(css) => onChange({ css }, "css")} />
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

function OwnCss({ css, onChange }: { css: string; onChange: (css: string | undefined) => void }) {
  const [names, setNames] = useState(false);
  const rules = useRules(css);
  return (
    <section aria-labelledby="look-css" className="space-y-2">
      <h3 id="look-css" className="text-sm font-semibold text-neutral-900">
        Own CSS
      </h3>
      <TextArea
        label="CSS for this map's page"
        description="It reaches this page only, on every map viewer link and embed. Keep the map's attribution readable: most basemaps' licences ask for it."
        className="[&_textarea]:font-mono [&_textarea]:text-xs"
        rows={10}
        spellCheck={false}
        maxLength={MAX_CSS}
        placeholder={EXAMPLE}
        value={css}
        onChange={(event) => onChange(event.target.value || undefined)}
      />
      {rules !== null && (
        <p role="status" className="text-xs text-neutral-600">
          {rules === 0
            ? "Your browser finds no rule in this yet."
            : `Your browser reads ${rules} ${rules === 1 ? "rule" : "rules"}.`}
        </p>
      )}
      <Button aria-expanded={names} onClick={() => setNames(!names)}>
        {names ? "Hide the names" : "Names of the parts"}
      </Button>
      {names && (
        <dl className="space-y-1.5 text-xs">
          {NAMES.map(([name, what]) => (
            <div key={name}>
              <dt className="font-mono text-neutral-900">{name}</dt>
              <dd className="text-neutral-600">{what}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** How many rules the browser reads in it; null for none to read. */
function useRules(css: string): number | null {
  const [rules, setRules] = useState<number | null>(null);
  useEffect(() => {
    if (!css.trim()) {
      setRules(null);
      return;
    }
    let old = false;
    import("../../page/ownCss.ts").then(
      ({ readCss }) => {
        if (!old) setRules(readCss(css).rules);
      },
      () => {},
    );
    return () => {
      old = true;
    };
  }, [css]);
  return rules;
}
