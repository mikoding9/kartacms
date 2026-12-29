/**
 * Layer detail › Overview › Made from (D-253): the layers it is made from and the steps
 * in words, whether it is up to date with them, its runs, and what can be done about it.
 */
import { lazy, type ReactNode, Suspense, useState } from "react";
import {
  LuCalendarClock,
  LuFileDown,
  LuPencil,
  LuPower,
  LuRefreshCw,
  LuUnlink,
} from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import { formatDateTime } from "../activity/shared.tsx";
import { type ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { formatRelative } from "../layers/PublishingTab.tsx";
import { ScheduleDetails, ScheduleDialog, useSchedule } from "../layers/ScheduleSection.tsx";
import { Card, useReloadLayerData } from "../layers/shared.tsx";
import {
  ActionsMenu,
  Alert,
  Badge,
  Button,
  Collapsible,
  ConfirmDialog,
  Spinner,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { type LayerRecipe, type RecipeStopped, recipeKey, type UsedTool } from "./api.ts";
import { valueText } from "./params.ts";
import { describeRecipe, describeStep, HIDDEN_LAYER } from "./words.ts";

// It brings the check of a recipe, which only the editor needs besides.
const SaveRecipeDialog = lazy(() => import("./SaveRecipeDialog.tsx"));

/** Why it stopped, and what to do. */
export const STOPPED: Record<RecipeStopped, { why: string; what: string }> = {
  row_rule: {
    why: "A layer it is made from has a row rule now. Making it again would show rows that the rule hides.",
    what: "Edit the recipe to use another layer, or ask an admin to take the rule off and press Run now.",
  },
  source_gone: {
    why: "A layer it is made from was deleted.",
    what: "Edit the recipe to use another layer, or keep the layer as it is.",
  },
  no_access: {
    why: "The person it runs for can no longer export every layer it is made from, or is gone.",
    what: "Someone who can export them can press Run now. It then runs for that person.",
  },
  tool_gone: {
    why: "A tool it needs isn't installed any more.",
    what: `Edit the recipe to do without it, or ask whoever runs this ${APP_NAME} to install it again and press Run now.`,
  },
  tool_changed: {
    why: "A tool it needs has changed, and the recipe doesn't fit it any more.",
    what: "Edit the recipe and fill in the step of that tool again.",
  },
};

export function MadeFromSection({ layer }: { layer: Layer }) {
  if (layer.canManage) return <ManagedSection layer={layer} />;
  return (
    <Card title="Made from">
      <p className="text-sm text-neutral-600">
        This layer is made from other layers. Whoever manages it can see which.
      </p>
    </Card>
  );
}

function ManagedSection({ layer }: { layer: Layer }) {
  const key = recipeKey(layer.id);
  const { data, error, isLoading, mutate } = useSWR<LayerRecipe, ApiError>(key);
  if (isLoading) {
    return (
      <Card title="Made from">
        <div className="flex justify-center py-4">
          <Spinner label="Loading the recipe" />
        </div>
      </Card>
    );
  }
  if (!data) {
    return (
      <Card title="Made from">
        <Alert title="The recipe could not be loaded">{error?.message}</Alert>
      </Card>
    );
  }
  return <ManagedRecipe layer={layer} data={data} reload={() => mutate()} />;
}

function ManagedRecipe({
  layer,
  data,
  reload,
}: {
  layer: Layer;
  data: LayerRecipe;
  reload: () => Promise<unknown>;
}) {
  const [, navigate] = useLocation();
  const { schedule, running, busy, words, store, changed, act, turn, mutate } = useSchedule(layer);
  const reloadLayer = useReloadLayerData(layer);
  const [dialog, setDialog] = useState<"times" | "keep" | "save" | null>(null);

  /** Why it didn't start: it can say to wait some minutes, which must stay to be read. */
  const [runError, setRunError] = useState<string | null>(null);

  const run = () => {
    setRunError(null);
    return act(
      "run",
      async () => {
        await api<unknown>(`${recipeKey(layer.id)}/run`, { method: "POST" });
        await Promise.all([mutate(), reload()]);
        return words.started;
      },
      setRunError,
    );
  };
  const keep = () =>
    act("remove", async () => {
      await api<void>(recipeKey(layer.id), { method: "DELETE" });
      setDialog(null);
      await reloadLayer();
      return "The layer is an ordinary layer now.";
    });

  return (
    <Card
      title="Made from"
      actions={
        <>
          <Button
            onClick={() => void run()}
            busy={busy === "run"}
            disabled={running || busy !== null}
          >
            {busy !== "run" && <LuRefreshCw className="size-4" aria-hidden />}
            Run now
          </Button>
          <ActionsMenu
            label="Recipe actions"
            items={[
              {
                label: "Edit recipe",
                icon: <LuPencil className="size-4" aria-hidden />,
                onSelect: () => navigate(`/layers/${layer.id}/recipe`),
              },
              {
                label: "Set times…",
                icon: <LuCalendarClock className="size-4" aria-hidden />,
                disabled: !schedule,
                onSelect: () => setDialog("times"),
              },
              ...(schedule && !schedule.stopped
                ? [
                    {
                      label: schedule.enabled ? "Pause" : "Go on by itself",
                      icon: <LuPower className="size-4" aria-hidden />,
                      disabled: busy !== null,
                      onSelect: () => void turn(schedule, !schedule.enabled),
                    },
                  ]
                : []),
              {
                label: "Save as a file…",
                icon: <LuFileDown className="size-4" aria-hidden />,
                onSelect: () => setDialog("save"),
              },
              {
                label: "Keep as it is…",
                icon: <LuUnlink className="size-4" aria-hidden />,
                onSelect: () => setDialog("keep"),
              },
            ]}
          />
        </>
      }
    >
      {runError && (
        <div className="mb-4">
          <Alert title="The layer was not made again">{runError}</Alert>
        </div>
      )}
      <RecipeDetails data={data} paused={schedule?.enabled === false}>
        {schedule && (
          <ScheduleDetails
            schedule={schedule}
            words={words}
            follows={data.follow}
            busy={busy !== null}
            onTurnOn={() => void turn(schedule, true)}
          />
        )}
      </RecipeDetails>
      {dialog === "times" && (
        <ScheduleDialog
          layer={layer}
          schedule={schedule}
          onClose={() => setDialog(null)}
          onSaved={async (saved) => {
            await store(saved);
            setDialog(null);
            toast.success(changed("Saved.", saved));
          }}
        />
      )}
      {dialog === "save" && (
        <Suspense fallback={null}>
          <SaveRecipeDialog layer={layer} recipe={data.recipe} onClose={() => setDialog(null)} />
        </Suspense>
      )}
      <ConfirmDialog
        open={dialog === "keep"}
        onOpenChange={(open) => !open && busy === null && setDialog(null)}
        title="Keep this layer as it is?"
        confirmLabel="Keep as it is"
        tone="danger"
        busy={busy === "remove"}
        onConfirm={() => void keep()}
      >
        <p>
          The recipe is lost, and can't be brought back. The layer no longer follows the layers it
          is made from.
        </p>
        <p className="mt-3">
          Its data, styles, permissions and maps stay. It becomes an ordinary layer: its features
          and fields can be changed, and its data replaced.
        </p>
      </ConfirmDialog>
    </Card>
  );
}

function RecipeDetails({
  data,
  paused,
  children,
}: {
  data: LayerRecipe;
  /** It doesn't run by itself now, whatever it follows. */
  paused: boolean;
  children: ReactNode;
}) {
  const { recipe, sources, current, follow, stopped, madeAt, stepCounts } = data;
  const titles = new Map(
    sources.flatMap(({ id, title }) => (title === null ? [] : [[id, title] as const])),
  );
  const words = { nameOf: (id: string) => titles.get(id) ?? HIDDEN_LAYER };
  const count = stepCounts.at(-1);
  return (
    <div className="space-y-4 text-sm">
      {stopped && (
        <Alert tone="warning" title="It is no longer made again by itself" live={false}>
          <p>{STOPPED[stopped].why} The layer keeps the data it has.</p>
          <p className="mt-1">{STOPPED[stopped].what}</p>
        </Alert>
      )}
      <p className="break-words text-neutral-900">{describeRecipe(recipe, words)}.</p>
      <div>
        <p className="flex flex-wrap items-center gap-2">
          {current ? (
            <Badge tone="green">Up to date</Badge>
          ) : (
            <Badge tone="amber">Not up to date</Badge>
          )}
          <span className="text-neutral-700">
            Made{" "}
            <time dateTime={madeAt} title={formatDateTime(madeAt)}>
              {formatRelative(madeAt)}
            </time>
            {count !== undefined && `, ${featuresText(count)}`}
          </span>
        </p>
        <p className="mt-1 text-xs text-neutral-500">
          {!current &&
            !stopped &&
            (follow && !paused
              ? "A source changed. The layer is made again by itself, at most once every 10 minutes. "
              : "A source changed. Press Run now to make the layer again. ")}
          Changes made to a source outside {APP_NAME} aren't seen until that layer is refreshed.
        </p>
      </div>
      <div>
        <h3 className="mb-1 font-medium text-neutral-800">Source layers</h3>
        <ul
          aria-label="Source layers"
          className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
        >
          {sources.map((source) => (
            <li
              key={source.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
            >
              {source.readable ? (
                <Link href={`/layers/${source.id}`} className="min-w-0 text-link hover:underline">
                  {source.title}
                </Link>
              ) : (
                <span className="text-neutral-600">
                  {source.title ?? HIDDEN_LAYER.replace(/^a/, "A")}
                </span>
              )}
              {!source.readable && source.title !== null ? (
                <Badge>Deleted</Badge>
              ) : (
                !source.current && <Badge tone="amber">Changed since</Badge>
              )}
            </li>
          ))}
        </ul>
      </div>
      {recipe.steps.length > 1 && (
        <div>
          <h3 className="mb-1 font-medium text-neutral-800">Steps</h3>
          <ol className="list-decimal space-y-1 pl-5 text-neutral-700">
            {recipe.steps.map((step, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a stored recipe's steps don't move.
              <li key={index}>
                {describeStep(step, recipe.source, words)}
                {stepCounts[index + 1] !== undefined && (
                  <span className="text-neutral-500"> ({featuresText(stepCounts[index + 1])})</span>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
      {data.usedTools?.map((tool) => (
        <ToolReport
          key={tool.step}
          tool={tool}
          nameOf={words.nameOf}
          whole={sources.every((source) => source.readable)}
        />
      ))}
      {children}
    </div>
  );
}

/** What a tool was given and said, folded. All of it is text from outside, shown as text. */
function ToolReport({
  tool,
  nameOf,
  whole,
}: {
  tool: UsedTool;
  nameOf: (id: string) => string;
  /** False when a layer is hidden from the reader: the server then leaves out what it said. */
  whole: boolean;
}) {
  const { step, name, version, image, inputs, params, used, notes } = tool;
  const given = [
    ...Object.entries(inputs).map(([key, id]) => [key, id === null ? "Not given" : nameOf(id)]),
    ...Object.entries(params).map(([key, value]) => [key, valueText(value)]),
  ];
  const reported = Object.entries(used).map(([key, value]) => [key, valueText(value)]);
  const title = (
    <span className="min-w-0 break-words">
      Step {step}: {name} {version}
    </span>
  );
  if (!whole) return <p className="text-neutral-700">{title}</p>;
  return (
    <Collapsible summary={title}>
      <div className="space-y-4 rounded-md border border-neutral-200 p-3">
        {given.length > 0 && (
          <div>
            <h4 className="font-medium text-neutral-800">What it was given</h4>
            <Values values={given} />
          </div>
        )}
        {reported.length + notes.length > 0 && (
          <div>
            <h4 className="font-medium text-neutral-800">Reported by the tool</h4>
            <p className="text-xs text-neutral-500">{APP_NAME} doesn't check it.</p>
            <Values values={reported} />
            {notes.map((note) => (
              <p key={note} className="mt-2 text-xs break-words text-neutral-700">
                {note}
              </p>
            ))}
          </div>
        )}
        {image && (
          <p className="text-xs break-all text-neutral-500">
            Image, as its operator states it: {image}
          </p>
        )}
      </div>
    </Collapsible>
  );
}

const Values = ({ values }: { values: string[][] }) => (
  <dl className="mt-1 divide-y divide-neutral-100 text-xs">
    {values.map(([name, value]) => (
      <div key={name} className="flex gap-3 py-1">
        <dt className="w-2/5 shrink-0 font-mono break-words text-neutral-600">{name}</dt>
        <dd className="min-w-0 break-words text-neutral-900">{value}</dd>
      </div>
    ))}
  </dl>
);

const featuresText = (count = 0) =>
  `${count.toLocaleString()} ${count === 1 ? "feature" : "features"}`;
