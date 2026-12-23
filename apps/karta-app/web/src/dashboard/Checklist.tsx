import { useState } from "react";
import { LuCircle, LuCircleCheck, LuX } from "react-icons/lu";
import { Link } from "wouter";
import { IconButton } from "../ui/index.tsx";
import { Card } from "./Card.tsx";

export interface ChecklistFacts {
  uploads: number;
  layers: number;
  styles: number;
  maps: number;
  /** Maps that are public, or shared with a team or by a key. */
  sharedMaps: number;
}

export interface ChecklistStep {
  label: string;
  hint: string;
  href: string;
  done: boolean;
}

/** The getting-started steps, each ticked from what exists (D-145). */
export function checklistSteps(facts: ChecklistFacts): ChecklistStep[] {
  return [
    {
      label: "Upload data",
      hint: "A GeoPackage, shapefile, GeoJSON, CSV or GeoTIFF.",
      href: "/files/uploads",
      done: facts.uploads > 0,
    },
    {
      label: "Create a layer",
      hint: "From an upload, a PostGIS table or a remote source.",
      href: "/layers/new",
      done: facts.layers > 0,
    },
    {
      label: "Style it",
      hint: "Colours, labels and icons, in the layer's Styles tab.",
      href: "/layers",
      done: facts.styles > 0,
    },
    {
      label: "Make a map",
      hint: "Arrange layers over a basemap.",
      href: "/maps",
      done: facts.maps > 0,
    },
    {
      label: "Share it",
      hint: "Make the map public, share it with a team, or give it a key.",
      href: "/maps",
      done: facts.sharedMaps > 0,
    },
  ];
}

const dismissedKey = (userId: string) => `karta.dashboard.checklist.dismissed.${userId}`;

function readDismissed(userId: string): boolean {
  try {
    return localStorage.getItem(dismissedKey(userId)) !== null;
  } catch {
    return false;
  }
}

/** The checklist card; hidden once every step is done or the user dismissed it. */
export function Checklist({ userId, facts }: { userId: string; facts: ChecklistFacts }) {
  const [dismissed, setDismissed] = useState(() => readDismissed(userId));
  const steps = checklistSteps(facts);
  const done = steps.filter((s) => s.done).length;
  if (dismissed || done === steps.length) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(dismissedKey(userId), new Date().toISOString());
    } catch {
      // Storage unavailable: it hides for this visit only.
    }
    setDismissed(true);
  };

  return (
    <Card
      title="Getting started"
      tour="checklist"
      className="lg:col-span-2"
      action={
        <IconButton label="Dismiss the checklist" onClick={dismiss}>
          <LuX aria-hidden className="size-4" />
        </IconButton>
      }
    >
      <p className="mb-3 text-sm text-neutral-600">
        {done} of {steps.length} done. Publish your first map in five steps.
      </p>
      <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {steps.map((step, i) => (
          <li key={step.label}>
            <Link
              href={step.href}
              className={`flex h-full flex-col gap-1 rounded-md border p-3 text-sm focus-visible:outline-2 focus-visible:outline-primary-600 ${
                step.done
                  ? "border-neutral-200 bg-neutral-50"
                  : "border-neutral-300 bg-surface hover:border-primary-600"
              }`}
            >
              <span className="flex items-center gap-2 font-medium text-neutral-900">
                {step.done ? (
                  <LuCircleCheck aria-hidden className="size-4 shrink-0 text-green-700" />
                ) : (
                  <LuCircle aria-hidden className="size-4 shrink-0 text-neutral-400" />
                )}
                <span className={step.done ? "text-neutral-600 line-through" : undefined}>
                  {i + 1}. {step.label}
                </span>
                <span className="sr-only">{step.done ? "(done)" : "(to do)"}</span>
              </span>
              <span className="text-xs text-neutral-600">{step.hint}</span>
            </Link>
          </li>
        ))}
      </ol>
    </Card>
  );
}
