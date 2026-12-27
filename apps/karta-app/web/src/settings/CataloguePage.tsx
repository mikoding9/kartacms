/**
 * Settings › Catalogue (D-122, D-199): whether public maps and layers are listed at
 * /explore, and how that page looks: whose it is, its heading, its colour, and what it
 * features, says and links to (D-200). The switch applies at once; the rest is saved with Save, and shown beside the form
 * before that. It says how many public maps and layers would be listed, so turning
 * it on is an informed choice.
 */
import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useDeferredValue,
  useId,
  useRef,
  useState,
} from "react";
import { LuExternalLink, LuImage, LuUpload } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type {
  CatalogueListedItem,
  CatalogueSetting,
  CatalogueSettings,
  CatalogueSettingsUpdate,
} from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SESSION_KEY } from "../auth/session.ts";
import { MarkdownField } from "../fields/MarkdownInput.tsx";
import { Card } from "../layers/shared.tsx";
import {
  Alert,
  Button,
  Checkbox,
  ColorField,
  PageHeader,
  Radio,
  RadioGroup,
  Slider,
  Spinner,
  Switch,
  TextArea,
  TextField,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import {
  FeaturedField,
  type LinkDraft,
  LinksField,
  linkProblem,
  linksOf,
  MAX_LINKS,
} from "./catalogueContent.tsx";
import { ACCEPT, type ImageUse, savedImageUrl, sendImage, shrink } from "./catalogueImages.ts";

// The public page's components and styles load only here.
const CataloguePreview = lazy(() => import("./CataloguePreview.tsx"));

const KEY = "/api/settings/catalogue";
export const MAX_TITLE = 100;
export const MAX_INTRO = 1000;
export const MAX_NAME = 60;
export const MAX_ABOUT = 20_000;
/** The server's limits: less than the first, and white text on a white picture is lost. */
const SHADE = { min: 55, max: 90 };
/** Karta's green, where the choice of an own colour starts. */
const KARTA_GREEN = "#3f4a2a";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "N public maps and M public layers would be listed." */
export function countsText(counts: CatalogueSettings["publicCounts"], enabled: boolean): string {
  const items = `${plural(counts.maps, "public map", "public maps")} and ${plural(counts.layers, "public layer", "public layers")}`;
  return `${items} ${enabled ? "are" : "would be"} listed.`;
}

export function CataloguePage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const { data, error, isLoading, mutate } = useSWR<CatalogueSettings, ApiError>(
    canAdminister ? KEY : null,
  );

  if (!canAdminister) {
    return (
      <div>
        <PageHeader title="Catalogue" />
        <Alert tone="info">Only administrators manage the catalogue.</Alert>
      </div>
    );
  }

  return (
    <div>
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
          {error?.message ?? NO_DATA}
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

/**
 * A picture that is saved (by name), or chosen and not sent yet. Its address lives as
 * long as the page: the form keeps the picture also while its field is not shown.
 */
type Picture = { name: string } | { blob: Blob; url: string } | null;

const saved = (name: string | null): Picture => (name ? { name } : null);
const nameOf = (picture: Picture) => (picture && "name" in picture ? picture.name : null);
const urlOf = (picture: Picture) =>
  picture && ("name" in picture ? savedImageUrl(picture.name) : picture.url);

interface Form {
  name: string;
  logo: Picture;
  logoDark: Picture;
  title: string;
  intro: string;
  hero: CatalogueSetting["hero"];
  heroImage: Picture;
  heroShade: number;
  accent: string | null;
  about: string;
  featured: CatalogueSetting["featured"];
  headerLinks: LinkDraft[];
  footerLinks: LinkDraft[];
  signIn: boolean;
}

const drafts = (links: CatalogueSetting["headerLinks"]): LinkDraft[] =>
  links.map((link, key) => ({ ...link, key }));

const formOf = (catalogue: CatalogueSetting): Form => ({
  name: catalogue.name ?? "",
  logo: saved(catalogue.logo),
  logoDark: saved(catalogue.logoDark),
  title: catalogue.title ?? "",
  intro: catalogue.intro ?? "",
  hero: catalogue.hero,
  heroImage: saved(catalogue.heroImage),
  heroShade: catalogue.heroShade,
  accent: catalogue.accent,
  about: catalogue.about ?? "",
  featured: catalogue.featured,
  headerLinks: drafts(catalogue.headerLinks),
  footerLinks: drafts(catalogue.footerLinks),
  signIn: catalogue.signIn,
});

const PICTURES = ["logo", "logoDark", "heroImage"] as const;

/** What Save changes, apart from pictures that are not sent yet. */
function changesOf(form: Form, catalogue: CatalogueSetting): CatalogueSettingsUpdate {
  const next = {
    name: form.name.trim() || null,
    title: form.title.trim() || null,
    intro: form.intro.trim() || null,
    logo: nameOf(form.logo),
    logoDark: nameOf(form.logoDark),
    hero: form.hero,
    heroImage: nameOf(form.heroImage),
    heroShade: form.heroShade,
    accent: form.accent,
    about: form.about.trim() || null,
    featured: form.featured,
    headerLinks: linksOf(form.headerLinks),
    footerLinks: linksOf(form.footerLinks),
    signIn: form.signIn,
  };
  return Object.fromEntries(
    Object.entries(next).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(catalogue[key as keyof typeof next]),
    ),
  );
}

const tooLong = (text: string, max: number) =>
  text.trim().length > max ? `At most ${max.toLocaleString("en")} characters.` : undefined;

function CatalogueForm({
  settings,
  onSaved,
}: {
  settings: CatalogueSettings;
  onSaved: (settings: CatalogueSettings) => void;
}) {
  const { catalogue, publicCounts } = settings;
  const switchId = useId();
  const [form, setForm] = useState(() => formOf(catalogue));
  // The titles of what is featured: the server's, and what was chosen since.
  const [known, setKnown] = useState<ReadonlyMap<string, CatalogueListedItem>>(
    () => new Map(settings.featured.map((item) => [item.id, item])),
  );
  const { mutate } = useSWRConfig();
  const [switching, setSwitching] = useState(false);
  const [busy, setBusy] = useState(false);

  const nameError = tooLong(form.name, MAX_NAME);
  const titleError = tooLong(form.title, MAX_TITLE);
  const introError = tooLong(form.intro, MAX_INTRO);
  const aboutError = tooLong(form.about, MAX_ABOUT);
  const badLink = [...form.headerLinks, ...form.footerLinks].some(linkProblem);
  const pictureMissing = form.hero === "picture" && !form.heroImage;
  const invalid = Boolean(
    nameError || titleError || introError || aboutError || badLink || pictureMissing,
  );
  const unsent = PICTURES.some((key) => form[key] && "blob" in form[key]);
  const dirty = unsent || Object.keys(changesOf(form, catalogue)).length > 0;
  const { dialog } = useUnsavedChangesGuard(
    dirty,
    "The catalogue has unsaved changes. They are lost if you leave.",
  );
  // Typing stays quick while the preview draws.
  const shown = useDeferredValue(form);

  const patch = (update: CatalogueSettingsUpdate) =>
    api<CatalogueSettings>(KEY, { method: "PATCH", body: update });

  const set = (change: Partial<Form>) => setForm((current) => ({ ...current, ...change }));

  async function toggle(update: Pick<CatalogueSettingsUpdate, "enabled" | "listAll">) {
    setSwitching(true);
    try {
      onSaved(await patch(update));
      // Badges and Share dialogs go by it.
      if (update.listAll !== undefined) void mutate(SESSION_KEY);
    } catch (caught) {
      toast.error(toMessage(caught), "The catalogue could not be switched");
    } finally {
      setSwitching(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || invalid || busy) return;
    setBusy(true);
    try {
      const sent = { ...form };
      for (const key of PICTURES) {
        const picture = sent[key];
        if (picture && "blob" in picture) {
          sent[key] = {
            name: await sendImage(key === "heroImage" ? "hero" : "logo", picture.blob),
          };
          // Kept, so that trying again after a failure doesn't send it twice.
          set({ [key]: sent[key] });
        }
      }
      const next = await patch(changesOf(sent, catalogue));
      setForm(formOf(next.catalogue));
      onSaved(next);
      toast.success(next.catalogue.enabled ? "Saved. Visitors see it within seconds." : "Saved.");
    } catch (caught) {
      toast.error(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const usesPicture = shown.hero === "picture" && shown.heroImage;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
      {dialog}
      <div className="space-y-6">
        <Card>
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <Switch
                label="List public maps and layers at /explore"
                checked={catalogue.enabled}
                disabled={switching}
                aria-describedby={`${switchId}-help`}
                onCheckedChange={(next) => void toggle({ enabled: next })}
              />
              {switching && <Spinner className="size-4 text-neutral-500" />}
            </div>
            <p id={`${switchId}-help`} className="text-sm text-neutral-600">
              {countsText(publicCounts, catalogue.enabled)} Private ones never are.
              {!catalogue.enabled &&
                " While it is off, /explore is not found and search engines are asked to stay away."}
            </p>
            <Switch
              label="Also list what publishers make public"
              checked={catalogue.listAll}
              disabled={switching}
              aria-describedby={`${switchId}-all`}
              onCheckedChange={(next) => void toggle({ listAll: next })}
            />
            <p id={`${switchId}-all`} className="text-sm text-neutral-600">
              {catalogue.listAll
                ? "Everything public is listed at once. Leave this on only where you trust everyone who can publish."
                : "What a publisher makes public opens by its link, until an admin ticks “List it in the public catalogue” for that map or layer."}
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
          </div>
        </Card>

        <form className="space-y-6" onSubmit={save} noValidate>
          <Card
            title="Name and logo"
            description="Whose catalogue it is, at the top of every page."
          >
            <div className="space-y-4">
              <TextField
                label="Name"
                description={
                  form.logo
                    ? "Shown in page titles. The logo stands at the top."
                    : "Without a name or logo, Karta's logo stands at the top."
                }
                placeholder="Your organisation"
                value={form.name}
                error={nameError}
                onChange={(event) => set({ name: event.target.value })}
              />
              <PictureField
                label="Logo"
                use="logo"
                picture={form.logo}
                onChange={(logo) => set(logo ? { logo } : { logo, logoDark: null })}
              />
              {form.logo && (
                <PictureField
                  label="Logo for the dark theme"
                  help="Only if the first is hard to see on a dark page."
                  use="logo"
                  dark
                  picture={form.logoDark}
                  onChange={(logoDark) => set({ logoDark })}
                />
              )}
            </div>
          </Card>

          <Card title="Heading">
            <div className="space-y-4">
              <TextField
                label="Title"
                description="Leave it empty for “Explore”."
                placeholder="Explore"
                value={form.title}
                error={titleError}
                onChange={(event) => set({ title: event.target.value })}
              />
              <TextArea
                label="Intro"
                description="A sentence or two about what people find here."
                value={form.intro}
                error={introError}
                rows={3}
                onChange={(event) => set({ intro: event.target.value })}
              />
              <div className="space-y-2">
                <p className="text-sm font-medium text-neutral-800">Background</p>
                <RadioGroup
                  aria-label="Background"
                  value={form.hero}
                  onValueChange={(hero) => set({ hero })}
                  className="space-y-2"
                >
                  <Radio value="painting" label="Karta's painting" />
                  <Radio value="picture" label="Your own picture" />
                  <Radio value="plain" label="A plain colour" />
                </RadioGroup>
              </div>
              {form.hero === "picture" && (
                <>
                  <PictureField
                    label="Picture"
                    help="A wide one works best. Links to the catalogue show it too."
                    use="hero"
                    picture={form.heroImage}
                    onChange={(heroImage) => set({ heroImage })}
                  />
                  {form.heroImage && (
                    <div className="space-y-1">
                      <div className="flex justify-between text-sm">
                        <span className="font-medium text-neutral-800">Darken the picture</span>
                        <span className="text-neutral-500">{form.heroShade} %</span>
                      </div>
                      <Slider
                        aria-label="Darken the picture"
                        value={form.heroShade}
                        min={SHADE.min}
                        max={SHADE.max}
                        valueText={(value) => `${value} %`}
                        onValueChange={(heroShade) => set({ heroShade })}
                      />
                      <p className="text-xs text-neutral-500">
                        It can't go lower, so that the title can always be read.
                      </p>
                    </div>
                  )}
                </>
              )}
            </div>
          </Card>

          <Card title="Colour" description="For buttons, links and a plain heading.">
            <div className="space-y-3">
              <Checkbox
                label="Use your own colour"
                checked={form.accent !== null}
                onCheckedChange={(own) =>
                  set({ accent: own ? (catalogue.accent ?? KARTA_GREEN) : null })
                }
              />
              {form.accent !== null && (
                <>
                  <ColorField
                    label="Colour"
                    value={form.accent}
                    onChange={(accent) => set({ accent })}
                  />
                  <p className="text-xs text-neutral-500">
                    Where it would be hard to see, Karta makes it darker or lighter.
                  </p>
                </>
              )}
            </div>
          </Card>

          <Card
            title="Featured"
            description="Up to four public maps or layers above the list, while nobody is searching."
          >
            <FeaturedField
              value={form.featured}
              known={known}
              onChange={(featured, added) => {
                if (added) setKnown((items) => new Map(items).set(added.id, added));
                set({ featured });
              }}
            />
          </Card>

          <Card title="About" description="A longer text under the list, for example who you are.">
            <MarkdownField
              label="Text"
              description="You can use Markdown, e.g. **bold**, lists and links. HTML is shown as text."
              value={form.about}
              error={aboutError}
              onChange={(about) => set({ about })}
            />
          </Card>

          <Card title="Links" description="Your website, contact, privacy or legal notice.">
            <div className="space-y-5">
              <LinksField
                label="At the top"
                max={MAX_LINKS.header}
                value={form.headerLinks}
                onChange={(headerLinks) => set({ headerLinks })}
              />
              <LinksField
                label="At the bottom"
                max={MAX_LINKS.footer}
                value={form.footerLinks}
                onChange={(footerLinks) => set({ footerLinks })}
              />
              <Checkbox
                label="Show “Sign in” at the top"
                description="Without it, people can still sign in at /login. It only looks tidier; it protects nothing."
                checked={form.signIn}
                onCheckedChange={(signIn) => set({ signIn })}
              />
            </div>
          </Card>

          <div className="sticky bottom-0 z-10 -mx-1 flex items-center justify-end gap-2 border-t border-neutral-200 bg-neutral-50 px-1 py-3">
            {dirty && !busy && (
              <Button onClick={() => setForm(formOf(catalogue))}>Discard changes</Button>
            )}
            <Button type="submit" variant="primary" busy={busy} disabled={!dirty || invalid}>
              Save
            </Button>
          </div>
        </form>
      </div>

      <div className="h-160 xl:sticky xl:top-6 xl:h-[calc(100vh-11rem)]">
        <Suspense fallback={<Spinner label="Loading the preview" />}>
          <CataloguePreview
            title={shown.title.trim() || "Explore"}
            intro={shown.intro.trim() || null}
            look={{
              name: shown.name.trim() || null,
              logoUrl: urlOf(shown.logo),
              logoDarkUrl: urlOf(shown.logoDark),
              hero: shown.hero === "picture" && !usesPicture ? "painting" : shown.hero,
              heroUrl: usesPicture ? urlOf(shown.heroImage) : null,
              heroShade: shown.heroShade,
              accent: shown.accent,
              headerLinks: linksOf(shown.headerLinks).filter((link) => link.label),
              footerLinks: linksOf(shown.footerLinks).filter((link) => link.label),
              signIn: shown.signIn,
            }}
            about={shown.about.trim() || null}
            featured={shown.featured.flatMap(({ id }) => known.get(id) ?? [])}
          />
        </Suspense>
      </div>
    </div>
  );
}

/** Chooses a picture; it is made smaller here, and sent with Save. */
function PictureField({
  label,
  help,
  use,
  dark,
  picture,
  onChange,
}: {
  label: string;
  help?: ReactNode;
  use: ImageUse;
  /** Shown on a dark ground, as it will be. */
  dark?: boolean;
  picture: Picture;
  onChange: (picture: Picture) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const url = urlOf(picture);

  async function choose(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError(undefined);
    try {
      const blob = await shrink(file, use);
      onChange({ blob, url: URL.createObjectURL(blob) });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "This picture can't be used.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-neutral-800">{label}</legend>
      <div className="flex items-center gap-3">
        <div
          className={`flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-neutral-200 ${
            use === "logo" ? "h-14 w-32 p-2" : "h-20 w-32"
          } ${dark ? "bg-[#271f19]" : use === "logo" ? "bg-white" : "bg-neutral-100"}`}
        >
          {url ? (
            <img
              src={url}
              alt={`${label}, as chosen`}
              className={
                use === "logo"
                  ? "max-h-full max-w-full object-contain"
                  : "h-full w-full object-cover"
              }
            />
          ) : (
            <LuImage className="size-5 text-neutral-400" aria-hidden />
          )}
        </div>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          className="hidden"
          aria-label={`File for: ${label}`}
          onChange={(event) => {
            void choose(event.target.files?.[0]);
            // The same file can be chosen again.
            event.target.value = "";
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button busy={busy} onClick={() => input.current?.click()}>
            {!busy && <LuUpload className="size-4" aria-hidden />}
            {picture ? "Replace" : "Choose"}
          </Button>
          {picture && (
            <Button
              onClick={() => {
                setError(undefined);
                onChange(null);
              }}
            >
              Remove
            </Button>
          )}
        </div>
      </div>
      {help && <p className="text-xs text-neutral-500">{help}</p>}
      {error && (
        <p role="alert" className="text-xs text-red-600">
          {error}
        </p>
      )}
    </fieldset>
  );
}
