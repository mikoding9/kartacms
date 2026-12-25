/**
 * Assets › Icons: sprite sets and their SVG icons (D-063). Each change starts a
 * sprite_build job; the list polls while a set's build is queued or running.
 * Icons are drawn from their uploaded SVGs. The sets are tabs (SetTabs), one open at a
 * time at /assets/icons/:slug; the search looks in all of them.
 */
import { type ChangeEvent, useRef, useState } from "react";
import { LuPencil, LuTrash2, LuUpload } from "react-icons/lu";
import { Link, useLocation } from "wouter";
import {
  excerpt,
  isJobActive,
  JobStatusBadge,
  POLL_MS,
  usePolledSWR,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Icon, Job, SpriteSet } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SearchBox } from "../ui/DataTable.tsx";
import {
  ActionsMenu,
  Alert,
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  PageHeader,
  TableSkeleton,
  TextField,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { SetTabs, setHref } from "./SetTabs.tsx";
import { SpriteIcon, useSpriteIndex } from "./sprite.tsx";

export const MAX_ICON_BYTES = 256 * 1024;
/** The server's limit for one upload (MAX_ICONS_PER_REQUEST). */
export const MAX_ICONS_PER_UPLOAD = 100;
const LIST = "/api/sprite-sets";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function spriteSetsRefreshInterval(data: { spriteSets: SpriteSet[] } | undefined): number {
  return data?.spriteSets.some((set) => set.job && isJobActive(set.job)) ? POLL_MS : 0;
}

/** Files the server would refuse before any is sent: too many, wrong extension or too large. */
export function checkIconFiles(files: File[]): string | null {
  if (files.length > MAX_ICONS_PER_UPLOAD)
    return `Upload at most ${MAX_ICONS_PER_UPLOAD} icons at a time: you chose ${files.length}.`;
  const notSvg = files.filter((file) => !file.name.toLowerCase().endsWith(".svg"));
  if (notSvg.length > 0)
    return `Only SVG files can be icons: ${notSvg.map((file) => file.name).join(", ")}.`;
  const large = files.filter((file) => file.size > MAX_ICON_BYTES);
  if (large.length > 0)
    return `Icons are at most 256 KB: ${large.map((file) => file.name).join(", ")} ${large.length === 1 ? "is" : "are"} larger.`;
  return null;
}

type NameDialog =
  | { kind: "new-set" }
  | { kind: "edit-set"; set: SpriteSet }
  | { kind: "rename-icon"; set: SpriteSet; icon: Icon };

const dialogKey = (dialog: NameDialog) =>
  dialog.kind === "new-set" ? "new" : dialog.kind === "edit-set" ? dialog.set.id : dialog.icon.id;

type DeleteTarget = { kind: "set"; set: SpriteSet } | { kind: "icon"; set: SpriteSet; icon: Icon };

const matching = (icons: Icon[], search: string) => {
  const wanted = search.trim().toLowerCase();
  return wanted ? icons.filter((icon) => icon.name.toLowerCase().includes(wanted)) : icons;
};

export function IconsPage({ slug }: { slug?: string | undefined }) {
  const [, navigate] = useLocation();
  const [search, setSearch] = useState("");
  const canAdminister = can(useCurrentUser(), "administer");
  const { data, error, isLoading, mutate } = usePolledSWR<{ spriteSets: SpriteSet[] }>(
    LIST,
    spriteSetsRefreshInterval,
  );
  const [dialog, setDialog] = useState<NameDialog | null>(null);
  const [toDelete, setToDelete] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function remove() {
    if (!toDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      if (toDelete.kind === "set") {
        await api<void>(`${LIST}/${toDelete.set.id}`, { method: "DELETE" });
      } else {
        await api<{ job: Job }>(`${LIST}/${toDelete.set.id}/icons/${toDelete.icon.id}`, {
          method: "DELETE",
        });
      }
      await mutate();
      if (toDelete.kind === "set") navigate("/assets/icons");
      setToDelete(null);
    } catch (caught) {
      setDeleteError(toMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  // A set that is gone, or none named: the first one.
  const current = data?.spriteSets.find((set) => set.slug === slug) ?? data?.spriteSets[0];
  const newSet = canAdminister ? () => setDialog({ kind: "new-set" }) : undefined;

  return (
    <div>
      <PageHeader
        title="Icons"
        description={
          <>
            SVG icons in sprite sets. A style refers to an icon as{" "}
            <span className="font-mono text-xs">karta-&lt;set&gt;:&lt;icon&gt;</span>. Each change
            rebuilds the set's sprite sheet.
          </>
        }
      />
      {!canAdminister && (
        <div className="mb-4">
          <Alert tone="info">Only administrators can change icons. You can view everything.</Alert>
        </div>
      )}
      {isLoading ? (
        <TableSkeleton label="Loading sprite sets" columns={3} />
      ) : error || !data ? (
        <Alert title="The sprite sets could not be loaded">
          {error?.message ?? "No data received."}
        </Alert>
      ) : !current ? (
        <EmptyState
          title="No sprite sets"
          action={newSet && <Button onClick={newSet}>New sprite set</Button>}
        >
          Create a set to upload icons into it.
        </EmptyState>
      ) : (
        <>
          <SetTabs
            sets={data.spriteSets}
            current={current}
            count={(set) => matching(set.icons, search).length}
            onNew={newSet}
          />
          <SetPanel
            key={current.id}
            set={current}
            search={search}
            onSearch={setSearch}
            canAdminister={canAdminister}
            onChanged={() => mutate()}
            onEdit={() => setDialog({ kind: "edit-set", set: current })}
            onDelete={() => {
              setDeleteError(null);
              setToDelete({ kind: "set", set: current });
            }}
            onRenameIcon={(icon) => setDialog({ kind: "rename-icon", set: current, icon })}
            onDeleteIcon={(icon) => {
              setDeleteError(null);
              setToDelete({ kind: "icon", set: current, icon });
            }}
          />
          {canAdminister && <IconSources />}
        </>
      )}

      {dialog && (
        <NameDialogView
          key={dialogKey(dialog)}
          dialog={dialog}
          onClose={() => setDialog(null)}
          onDone={async (created) => {
            await mutate();
            setDialog(null);
            if (created) navigate(setHref(created));
          }}
        />
      )}

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && !deleting && setToDelete(null)}
        title={
          toDelete?.kind === "set"
            ? `Delete the set “${toDelete.set.name}”?`
            : `Delete the icon “${toDelete?.icon.name ?? ""}”?`
        }
        confirmLabel="Delete"
        tone="danger"
        busy={deleting}
        onConfirm={remove}
      >
        {toDelete?.kind === "set" ? (
          <p>
            Its icons are removed too. Styles that use{" "}
            <span className="font-mono">karta-{toDelete.set.slug}:…</span> show no icon.
          </p>
        ) : (
          <p>The sheet is rebuilt without it. Styles that use it show no icon.</p>
        )}
        {deleteError && (
          <div className="mt-3">
            <Alert>{deleteError}</Alert>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-primary-700 underline"
    >
      {children}
    </a>
  );
}

/** Where to find icons, with the credit (D-149). */
function IconSources() {
  return (
    <div className="mt-4 space-y-1 text-xs text-neutral-600">
      <p>
        Need icons?{" "}
        <ExternalLink href="https://rapideditor.github.io/temaki/docs/">Temaki</ExternalLink> has
        over 500 free map icons.{" "}
        <ExternalLink href="https://github.com/rapideditor/temaki/archive/refs/heads/main.zip">
          Download them
        </ExternalLink>
        , unzip, and upload the ones you want from the <span className="font-mono">icons</span>{" "}
        folder. A few are drawn larger than the rest; set their size in the style.
      </p>
      <p>
        Temaki icons by Bryan Housel, Quincy Morgan and contributors, dedicated to the public domain
        (
        <ExternalLink href="https://creativecommons.org/publicdomain/zero/1.0/">
          CC0 1.0
        </ExternalLink>
        ).
      </p>
    </div>
  );
}

/** The set's build, when there is something to say of it: a finished one is no news. */
function BuildStatus({ set: { job, built } }: { set: SpriteSet }) {
  if (job && job.status !== "succeeded") {
    return (
      <Link href={`/jobs/${job.id}`} className="inline-flex" aria-label="Open the build job">
        <JobStatusBadge status={job.status} />
      </Link>
    );
  }
  return built ? null : <Badge>Not built</Badge>;
}

/** The open set: joined to its tab, with what can be done to it and its icons. */
function SetPanel({
  set,
  search,
  onSearch,
  canAdminister,
  onChanged,
  onEdit,
  onDelete,
  onRenameIcon,
  onDeleteIcon,
}: {
  set: SpriteSet;
  search: string;
  onSearch: (search: string) => void;
  canAdminister: boolean;
  onChanged: () => Promise<unknown>;
  onEdit: () => void;
  onDelete: () => void;
  onRenameIcon: (icon: Icon) => void;
  onDeleteIcon: (icon: Icon) => void;
}) {
  const { data: index } = useSpriteIndex(set.spriteUrl);
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;
    const problem = checkIconFiles(files);
    if (problem) {
      toast.error(problem);
      return;
    }
    const form = new FormData();
    for (const file of files) form.append("file", file, file.name);
    setUploading(true);
    try {
      const result = await api<{ icons: Icon[]; job: Job }>(`${LIST}/${set.id}/icons`, {
        method: "POST",
        body: form,
      });
      await onChanged();
      const count = result.icons.length;
      toast.success(
        `Added ${count} icon${count === 1 ? "" : "s"}. The sprite sheet is being rebuilt.`,
      );
    } catch (caught) {
      toast.error(toMessage(caught));
    } finally {
      setUploading(false);
    }
  }

  const failed = set.job?.status === "failed" ? set.job.error : null;

  const icons = matching(set.icons, search);
  const menu = [
    {
      label: "Edit set",
      icon: <LuPencil className="size-4" aria-hidden />,
      onSelect: onEdit,
    },
    // The default set always stays.
    ...(set.slug === "default"
      ? []
      : [
          {
            label: "Delete set",
            danger: true,
            icon: <LuTrash2 className="size-4" aria-hidden />,
            onSelect: onDelete,
          },
        ]),
  ];

  return (
    <section aria-label={set.name} className="rounded-lg border border-neutral-200 bg-surface p-5">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchBox
          value={search}
          placeholder="Search icons"
          label="Search icons"
          onChange={onSearch}
        />
        <span className="font-mono text-xs text-neutral-500">karta-{set.slug}</span>
        <Badge>{set.sdf ? "Recolourable" : "Own colours"}</Badge>
        <BuildStatus set={set} />
        {canAdminister && (
          <div className="ml-auto flex items-center gap-2">
            <input
              ref={input}
              type="file"
              accept=".svg,image/svg+xml"
              multiple
              className="hidden"
              aria-label={`SVG files for ${set.name}`}
              onChange={upload}
            />
            <Button variant="primary" busy={uploading} onClick={() => input.current?.click()}>
              {!uploading && <LuUpload className="size-4" aria-hidden />}
              Upload icons
            </Button>
            <ActionsMenu label={`More actions for ${set.name}`} items={menu} />
          </div>
        )}
      </div>
      {failed && (
        <div className="mb-3">
          <Alert title="The last build failed">{excerpt(failed, 200)}</Alert>
        </div>
      )}
      {set.icons.length === 0 ? (
        <p className="text-sm text-neutral-500">
          No icons yet.
          {canAdminister
            ? ` Upload up to ${MAX_ICONS_PER_UPLOAD} SVG files at a time, 256 KB each.`
            : ""}
        </p>
      ) : icons.length === 0 ? (
        <p className="text-sm text-neutral-500">
          No icon here matches “{search.trim()}”. The tabs show how many match in each set.
        </p>
      ) : (
        <ul
          aria-label={`Icons in ${set.name}`}
          className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-2"
        >
          {icons.map((icon) => (
            <li
              key={icon.id}
              className="group relative flex flex-col items-center gap-2 rounded-md border border-neutral-200 px-2 pt-5 pb-3"
            >
              <SpriteIcon set={set} icon={icon} index={index} box={40} />
              <span
                className="line-clamp-2 w-full text-center font-mono text-xs break-words"
                title={icon.name}
              >
                {icon.name}
              </span>
              {canAdminister && (
                <span className="absolute top-1 right-1 focus-within:opacity-100 group-hover:opacity-100 has-data-popup-open:opacity-100 [@media(hover:hover)]:opacity-0">
                  <ActionsMenu
                    compact
                    label={`Actions for ${icon.name}`}
                    items={[
                      {
                        label: "Rename",
                        icon: <LuPencil className="size-4" aria-hidden />,
                        onSelect: () => onRenameIcon(icon),
                      },
                      {
                        label: "Delete",
                        danger: true,
                        icon: <LuTrash2 className="size-4" aria-hidden />,
                        onSelect: () => onDeleteIcon(icon),
                      },
                    ]}
                  />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function NameDialogView({
  dialog,
  onClose,
  onDone,
}: {
  dialog: NameDialog;
  onClose: () => void;
  /** With the set, when a new one was made. */
  onDone: (created?: SpriteSet) => Promise<void>;
}) {
  const initial =
    dialog.kind === "new-set"
      ? ""
      : dialog.kind === "edit-set"
        ? dialog.set.name
        : dialog.icon.name;
  const [name, setName] = useState(initial);
  const [sdf, setSdf] = useState(dialog.kind === "edit-set" ? dialog.set.sdf : true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const title =
    dialog.kind === "new-set"
      ? "New sprite set"
      : dialog.kind === "edit-set"
        ? `Edit “${dialog.set.name}”`
        : `Rename icon “${dialog.icon.name}”`;

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Enter a name.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (dialog.kind === "new-set") {
        const { spriteSet } = await api<{ spriteSet: SpriteSet }>(LIST, {
          method: "POST",
          body: { name: trimmed, sdf },
        });
        await onDone(spriteSet);
        return;
      } else if (dialog.kind === "edit-set") {
        await api(`${LIST}/${dialog.set.id}`, { method: "PATCH", body: { name: trimmed, sdf } });
      } else {
        await api(`${LIST}/${dialog.set.id}/icons/${dialog.icon.id}`, {
          method: "PATCH",
          body: { name: trimmed },
        });
      }
      await onDone();
    } catch (caught) {
      setError(toMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={title}
      description={
        dialog.kind === "edit-set"
          ? `The set keeps its slug, karta-${dialog.set.slug}, so styles using it keep working.`
          : dialog.kind === "rename-icon"
            ? "Styles that use the old name show no icon until they are changed."
            : undefined
      }
      submitLabel={
        dialog.kind === "new-set" ? "Create" : dialog.kind === "edit-set" ? "Save" : "Rename"
      }
      busy={busy}
      onSubmit={submit}
    >
      <TextField
        label="Name"
        value={name}
        autoFocus
        error={error}
        onChange={(event) => setName(event.target.value)}
      />
      {dialog.kind !== "rename-icon" && (
        <Checkbox
          label="Recolourable icons"
          description="Each icon becomes one shape that styles can colour. Turn off for logos and other icons with several colours."
          checked={sdf}
          onCheckedChange={setSdf}
        />
      )}
    </FormDialog>
  );
}
