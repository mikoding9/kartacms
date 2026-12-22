/**
 * Settings › Catalogue (D-122): whether public maps and layers are listed at
 * /explore, and the catalogue's title and intro. The switch applies at once;
 * the title and intro are saved with Save. It says how many public maps and
 * layers would be listed, so turning it on is an informed choice.
 */
import { type FormEvent, useId, useState } from "react";
import { LuCheck, LuExternalLink } from "react-icons/lu";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import type { CatalogueSettings, CatalogueSettingsUpdate } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Card, cx } from "../layers/shared.tsx";
import { Alert, Button, PageHeader, Spinner, TextArea, TextField } from "../ui/index.tsx";

const KEY = "/api/settings/catalogue";
export const MAX_TITLE = 100;
export const MAX_INTRO = 1000;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "N public maps and M public layers would be listed." */
export function countsText(counts: CatalogueSettings["publicCounts"], enabled: boolean): string {
  const items = `${plural(counts.maps, "public map", "public maps")} and ${plural(counts.layers, "public layer", "public layers")}`;
  return `${items} ${enabled ? "are" : "would be"} listed.`;
}

export function CataloguePage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const { data, error, isLoading, mutate } = useSWR<CatalogueSettings, ApiError>(
    isAdmin ? KEY : null,
  );

  if (!isAdmin) {
    return (
      <div>
        <PageHeader title="Catalogue" />
        <Alert tone="info">Only administrators manage the catalogue.</Alert>
      </div>
    );
  }

  return (
    <div className="max-w-2xl">
      <PageHeader
        title="Catalogue"
        description="A public page where people find your public maps and layers without being sent a link."
      />
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading the catalogue settings" />
        </div>
      ) : error || !data ? (
        <Alert title="The catalogue settings could not be loaded">
          {error?.message ?? "No data received."}
        </Alert>
      ) : (
        <CatalogueForm
          settings={data}
          onSaved={(next) => {
            void mutate(next, { revalidate: false });
          }}
        />
      )}
    </div>
  );
}

function CatalogueForm({
  settings,
  onSaved,
}: {
  settings: CatalogueSettings;
  onSaved: (settings: CatalogueSettings) => void;
}) {
  const { catalogue, publicCounts } = settings;
  const switchId = useId();
  const [form, setForm] = useState({
    title: catalogue.title ?? "",
    intro: catalogue.intro ?? "",
  });
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const title = form.title.trim();
  const intro = form.intro.trim();
  const titleError = title.length > MAX_TITLE ? `At most ${MAX_TITLE} characters.` : undefined;
  const introError = intro.length > MAX_INTRO ? `At most ${MAX_INTRO} characters.` : undefined;
  const changes: CatalogueSettingsUpdate = {};
  if (title !== (catalogue.title ?? "")) changes.title = title === "" ? null : title;
  if (intro !== (catalogue.intro ?? "")) changes.intro = intro === "" ? null : intro;
  const dirty = Object.keys(changes).length > 0;

  const patch = (update: CatalogueSettingsUpdate) =>
    api<CatalogueSettings>(KEY, { method: "PATCH", body: update });

  async function toggle(enabled: boolean) {
    setSwitching(true);
    setSwitchError(null);
    try {
      onSaved(await patch({ enabled }));
    } catch (caught) {
      setSwitchError(toMessage(caught));
    } finally {
      setSwitching(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || titleError || introError) return;
    setBusy(true);
    setError(null);
    try {
      const next = await patch(changes);
      setForm({ title: next.catalogue.title ?? "", intro: next.catalogue.intro ?? "" });
      onSaved(next);
      setSaved(true);
    } catch (caught) {
      setError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const set = (field: keyof typeof form) => (event: { target: { value: string } }) => {
    setSaved(false);
    setForm((current) => ({ ...current, [field]: event.target.value }));
  };

  return (
    <div className="space-y-6">
      <Card>
        <div className="space-y-3">
          <label htmlFor={switchId} className="flex cursor-pointer items-center gap-3">
            <span className="relative inline-flex">
              <input
                id={switchId}
                type="checkbox"
                role="switch"
                aria-checked={catalogue.enabled}
                checked={catalogue.enabled}
                disabled={switching}
                aria-describedby={`${switchId}-help`}
                onChange={(event) => void toggle(event.target.checked)}
                className="peer sr-only"
              />
              <span
                aria-hidden
                className={cx(
                  "h-5 w-9 rounded-full transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary-600",
                  catalogue.enabled ? "bg-primary-600" : "bg-neutral-300",
                )}
              />
              <span
                aria-hidden
                className={cx(
                  "absolute top-0.5 left-0.5 size-4 rounded-full bg-surface shadow transition-transform",
                  catalogue.enabled && "translate-x-4",
                )}
              />
            </span>
            <span className="text-sm font-medium text-neutral-900">
              List public maps and layers at /explore
            </span>
            {switching && <Spinner className="size-4 text-neutral-500" />}
          </label>
          <p id={`${switchId}-help`} className="text-sm text-neutral-600">
            {countsText(publicCounts, catalogue.enabled)} Private maps and layers are never listed.
            {!catalogue.enabled &&
              " While it is off, /explore is not found and search engines are asked to stay away."}
          </p>
          {catalogue.enabled && (
            <a
              href="/explore"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-sm text-link hover:underline"
            >
              Open the catalogue
              <LuExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
          {switchError && <Alert>{switchError}</Alert>}
        </div>
      </Card>

      <Card title="Title and intro" description="Shown at the top of the catalogue.">
        <form className="space-y-4" onSubmit={save} noValidate>
          <TextField
            label="Title"
            description="Leave it empty for “Explore”."
            placeholder="Explore"
            value={form.title}
            error={titleError}
            onChange={set("title")}
          />
          <TextArea
            label="Intro"
            description="A sentence or two about what people find here."
            value={form.intro}
            error={introError}
            rows={4}
            onChange={set("intro")}
          />
          {error && <Alert>{error}</Alert>}
          {saved && !dirty && (
            <p role="status" className="flex items-center gap-1 text-sm text-green-700">
              <LuCheck className="size-4" aria-hidden /> Saved
            </p>
          )}
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              busy={busy}
              disabled={!dirty || Boolean(titleError || introError)}
            >
              Save
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
