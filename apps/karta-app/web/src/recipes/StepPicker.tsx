/** What a step can do, one line each: Karta's own steps, then the installed tools. */
import type { ToolManifest } from "@karta/job-types/tool";
import { useEffect, useId, useRef } from "react";
import type { IconType } from "react-icons";
import {
  LuCircleDashed,
  LuCombine,
  LuEraser,
  LuFilter,
  LuGrid3X3,
  LuLink2,
  LuMapPin,
  LuScissors,
  LuTrendingUp,
  LuWaves,
  LuWrench,
  LuX,
} from "react-icons/lu";
import { Badge, Button, IconButton } from "../ui/index.tsx";
import { TOOLS, type Tool } from "./words.ts";

export const TOOL_ICON: Record<Tool, IconType> = {
  filter: LuFilter,
  select: LuMapPin,
  buffer: LuCircleDashed,
  clip: LuScissors,
  erase: LuEraser,
  join: LuLink2,
  dissolve: LuCombine,
  slope: LuTrendingUp,
  contours: LuWaves,
  zonal: LuGrid3X3,
  custom: LuWrench,
};

/** The step's name, and what GIS calls it where Karta says it plainer. */
export const StepName = ({ tool }: { tool: Tool }) => {
  const { label, term } = TOOLS[tool];
  return term ? (
    <>
      {label}{" "}
      <span className="ml-0.5 font-sans text-xs font-normal text-neutral-500">({term})</span>
    </>
  ) : (
    label
  );
};

export function StepPicker({
  steps,
  tools,
  onPick,
  onCancel,
}: {
  steps: readonly Tool[];
  tools: readonly ToolManifest[];
  /** `name`: of the installed tool. */
  onPick: (tool: Tool, name?: string) => void;
  onCancel: (() => void) | undefined;
}) {
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const opened = useRef(onCancel !== undefined);
  // Opened by a button that is gone now.
  useEffect(() => {
    if (opened.current) list.current?.querySelector("button")?.focus();
  }, []);
  return (
    <section
      aria-labelledby={id}
      className="rounded-md border border-dashed border-neutral-300 p-3"
      onKeyDown={(event) => event.key === "Escape" && onCancel?.()}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 id={id} className="text-sm font-medium text-neutral-800">
          What should this step do?
        </h3>
        {onCancel && (
          <IconButton label="Don't add a step" onClick={onCancel}>
            <LuX className="size-4" aria-hidden />
          </IconButton>
        )}
      </div>
      <ul ref={list} className="grid gap-1 sm:grid-cols-2">
        {steps.map((tool) => (
          <Choice key={tool} tool={tool} help={TOOLS[tool].help} onPick={() => onPick(tool)}>
            <StepName tool={tool} />
          </Choice>
        ))}
        {tools.map(({ name, title, description }) => (
          <Choice key={name} tool="custom" help={description} onPick={() => onPick("custom", name)}>
            <span className="break-words">{title}</span> <Badge>Experimental</Badge>
          </Choice>
        ))}
      </ul>
    </section>
  );
}

function Choice({
  tool,
  help,
  onPick,
  children,
}: {
  tool: Tool;
  help: string | undefined;
  onPick: () => void;
  children: React.ReactNode;
}) {
  const Icon = TOOL_ICON[tool];
  return (
    <li className="flex min-w-0">
      <Button
        variant="ghost"
        className="w-full items-start! justify-start! gap-3! px-2! text-left"
        onClick={onPick}
      >
        <Icon className="mt-0.5 size-4 shrink-0 text-neutral-500" aria-hidden />
        <span className="min-w-0">
          <span className="block text-neutral-900">{children}</span>
          {help && (
            <span className="line-clamp-3 text-xs font-normal break-words text-neutral-600">
              {help}
            </span>
          )}
        </span>
      </Button>
    </li>
  );
}
