/** A layer's last imports: where each one is, what it did, its report and Undo (D-190). */
import { useEffect, useRef, useState } from "react";
import { LuImages } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { Time } from "../activity/shared.tsx";
import { Button, ButtonLink } from "../ui/index.tsx";
import { importPage, isActive, reloadAttachments, useImports } from "./api.ts";
import { UndoButton } from "./parts.tsx";
import { importLine } from "./texts.ts";
import type { PhotoImport } from "./types.ts";

const SHOWN = 3;

/** For the layer's Photos and files section: the way to an import, or back to the one under way. */
export function ImportsOfLayer({ layerId, canAdd }: { layerId: string; canAdd: boolean }) {
  const { data, error } = useImports(layerId);
  const { mutate } = useSWRConfig();
  // One ended while this is open, here or elsewhere: how many photos there are changed.
  const over = data?.imports
    .filter((item) => !isActive(item))
    .map((item) => `${item.id}:${item.status}`)
    .join();
  const seen = useRef(over);
  useEffect(() => {
    const before = seen.current;
    seen.current = over;
    if (before !== undefined && before !== over) void reloadAttachments(mutate, layerId);
  }, [over, mutate, layerId]);
  const imports = data?.imports ?? [];
  const active = imports.find(isActive);
  if (!canAdd && imports.length === 0) return null;
  return (
    <div className="space-y-3 border-t border-neutral-200 pt-4">
      {canAdd &&
        (active ? (
          <ButtonLink href={importPage(layerId, active.id)} variant="primary">
            Go on with the import
          </ButtonLink>
        ) : (
          <div>
            <ButtonLink href={importPage(layerId)}>
              <LuImages className="size-4" aria-hidden />
              Add many photos…
            </ButtonLink>
            <p className="mt-1 text-xs text-neutral-600">
              From a zip. The files find their features by name.
            </p>
          </div>
        ))}
      {error && !data ? (
        <p className="text-sm text-neutral-600">The last imports could not be loaded.</p>
      ) : (
        <ImportList layerId={layerId} imports={imports} />
      )}
    </div>
  );
}

export function ImportList({ layerId, imports }: { layerId: string; imports: PhotoImport[] }) {
  const [all, setAll] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  if (imports.length === 0) return null;
  return (
    <div>
      <h3
        ref={headingRef}
        tabIndex={-1}
        className="mb-1 text-sm font-medium text-neutral-800 outline-none"
      >
        Last imports
      </h3>
      <ul
        aria-label="Last imports"
        className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
      >
        {(all ? imports : imports.slice(0, SHOWN)).map((item) => (
          <li
            key={item.id}
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 text-sm"
          >
            <div className="min-w-0 flex-1 basis-48">
              <p className="break-words">
                <span className="font-medium break-all text-neutral-900">{item.filename}</span>{" "}
                <span className="text-xs whitespace-nowrap text-neutral-500">
                  <Time iso={item.finishedAt ?? item.createdAt} />
                </span>
              </p>
              <p className="text-neutral-700">{importLine(item)}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Link
                href={importPage(layerId, item.id)}
                className="link-inline"
                aria-label={`${isActive(item) ? "Open" : "See the report"}: ${item.filename}`}
              >
                {isActive(item) ? "Open" : "See the report"}
              </Link>
              {item.canUndo && (
                <UndoButton layerId={layerId} item={item} focusAfter={() => headingRef.current} />
              )}
            </div>
          </li>
        ))}
      </ul>
      {imports.length > SHOWN && (
        <Button variant="ghost" className="mt-1" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${imports.length}`}
        </Button>
      )}
    </div>
  );
}
