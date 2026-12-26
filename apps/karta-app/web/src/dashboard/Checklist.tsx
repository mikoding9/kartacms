import { useEffect, useState } from "react";
import { LuCircle, LuCircleCheck, LuX } from "react-icons/lu";
import { Link } from "wouter";
import { IconButton } from "../ui/index.tsx";
import { Card } from "./Card.tsx";
import type { FirstSteps } from "./types.ts";

export interface ChecklistStep {
  label: string;
  hint: string;
  href: string;
  done: boolean;
}

/**
 * The getting-started steps, the same four for admins and publishers, each ticked by
 * what this person did themselves (`firstSteps` of GET /api/stats). The server decides
 * what counts, so sample data is left out there.
 */
export function checklistSteps(done: FirstSteps, admin: boolean): ChecklistStep[] {
  return [
    {
      label: "Add data",
      hint: admin
        ? "Upload a file, or use a PostGIS table or a remote source."
        : "Upload a GeoPackage, Shapefile, GeoJSON, CSV or GeoTIFF.",
      href: "/layers/new",
      done: done.data,
    },
    {
      label: "Style it",
      hint: "Change its colours, labels or icons, in the layer's Styles tab.",
      href: "/layers",
      done: done.style,
    },
    {
      label: "Make a map",
      hint: "Arrange layers over a basemap.",
      href: "/maps",
      done: done.map,
    },
    {
      label: "Share it",
      hint: admin
        ? "Make the map public, share it with a team, or give it a key."
        : "Share the map with your teams, or make it public if a team of yours may.",
      href: "/maps",
      done: done.share,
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

function storeDismissed(userId: string) {
  try {
    localStorage.setItem(dismissedKey(userId), new Date().toISOString());
  } catch {
    // Storage unavailable: it hides for this visit only.
  }
}

/** The checklist card; hidden once every step is done or the user dismissed it. */
export function Checklist({
  userId,
  admin,
  firstSteps,
}: {
  userId: string;
  admin: boolean;
  firstSteps: FirstSteps;
}) {
  const [dismissed, setDismissed] = useState(() => readDismissed(userId));
  const steps = checklistSteps(firstSteps, admin);
  const done = steps.filter((s) => s.done).length;
  const complete = done === steps.length;
  // For good: a step can come undone, when a map is deleted or the audit log forgets.
  useEffect(() => {
    if (complete) storeDismissed(userId);
  }, [complete, userId]);
  if (dismissed || complete) return null;

  const dismiss = () => {
    storeDismissed(userId);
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
        {done} of {steps.length} done. Publish your first map in four steps.
      </p>
      <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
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
