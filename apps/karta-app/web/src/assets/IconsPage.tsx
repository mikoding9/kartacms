/**
 * Assets › Icons: sprite sets and their SVG icons (D-063). Each change starts a
 * sprite_build job; the list polls while a set's build is queued or running.
 * Icons are drawn from the set's built 1x sheet.
 */
import { type ChangeEvent, useRef, useState } from "react";
import { LuPencil, LuPlus, LuTrash2, LuUpload } from "react-icons/lu";
import { Link } from "wouter";
import {
  excerpt,
  isJobActive,
  JobStatusBadge,
  POLL_MS,
  usePolledSWR,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Icon, Job, SpriteSet } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Card } from "../layers/shared.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  PageHeader,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { SpriteIcon, useSpriteIndex } from "./sprite.tsx";

export const MAX_ICON_BYTES = 256 * 1024;
const LIST = "/api/sprite-sets";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function spriteSetsRefreshInterval(data: { spriteSets: SpriteSet[] } | undefined): number {
  return data?.spriteSets.some((set) => set.job && isJobActive(set.job)) ? POLL_MS : 0;
}

/** Files the server would refuse before any is sent: wrong extension or too large. */
export function checkIconFiles(files: File[]): string | null {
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
  | { kind: "rename-set"; set: SpriteSet }
  | { kind: "rename-icon"; set: SpriteSet; icon: Icon };

const dialogKey = (dialog: NameDialog) =>
  dialog.kind === "new-set" ? "new" : dialog.kind === "rename-set" ? dialog.set.id : dialog.icon.id;

type DeleteTarget = { kind: "set"; set: SpriteSet } | { kind: "icon"; set: SpriteSet; icon: Icon };

export function IconsPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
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
      setToDelete(null);
    } catch (caught) {
      setDeleteError(toMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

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
        actions={
          isAdmin ? (
            <Button variant="primary" onClick={() => setDialog({ kind: "new-set" })}>
              <LuPlus className="size-4" aria-hidden />
              New sprite set
            </Button>
          ) : undefined
        }
      />
      {!isAdmin && (
        <div className="mb-4">
          <Alert tone="info">Only administrators can change icons. You can view everything.</Alert>
        </div>
      )}
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading sprite sets" />
        </div>
      ) : error || !data ? (
        <Alert title="The sprite sets could not be loaded">
          {error?.message ?? "No data received."}
        </Alert>
      ) : data.spriteSets.length === 0 ? (
        <EmptyState title="No sprite sets">Create a set to upload icons into it.</EmptyState>
      ) : (
        <div className="space-y-6">
          {data.spriteSets.map((set) => (
            <SpriteSetCard
              key={set.id}
              set={set}
              isAdmin={isAdmin}
              onChanged={() => mutate()}
              onRename={() => setDialog({ kind: "rename-set", set })}
              onDelete={() => {
                setDeleteError(null);
                setToDelete({ kind: "set", set });
              }}
              onRenameIcon={(icon) => setDialog({ kind: "rename-icon", set, icon })}
              onDeleteIcon={(icon) => {
                setDeleteError(null);
                setToDelete({ kind: "icon", set, icon });
              }}
            />
          ))}
        </div>
      )}

      {dialog && (
        <NameDialogView
          key={dialogKey(dialog)}
          dialog={dialog}
          onClose={() => setDialog(null)}
          onDone={async () => {
            await mutate();
            setDialog(null);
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

function BuildStatus({ set }: { set: SpriteSet }) {
  const job = set.job;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {job ? (
        <>
          <span className="text-neutral-600">Build</span>
          <Link
            href={`/activity/jobs/${job.id}`}
            className="inline-flex"
            aria-label="Open the build job"
          >
            <JobStatusBadge status={job.status} />
          </Link>
        </>
      ) : set.built ? (
        <Badge tone="green">Built</Badge>
      ) : (
        <Badge>Not built</Badge>
      )}
      {set.built && <Badge>rev {set.revision}</Badge>}
    </span>
  );
}

function SpriteSetCard({
  set,
  isAdmin,
  onChanged,
  onRename,
  onDelete,
  onRenameIcon,
  onDeleteIcon,
}: {
  set: SpriteSet;
  isAdmin: boolean;
  onChanged: () => Promise<unknown>;
  onRename: () => void;
  onDelete: () => void;
  onRenameIcon: (icon: Icon) => void;
  onDeleteIcon: (icon: Icon) => void;
}) {
  const { data: index } = useSpriteIndex(set.spriteUrl);
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;
    const problem = checkIconFiles(files);
    if (problem) {
      setNotice({ tone: "error", text: problem });
      return;
    }
    const form = new FormData();
    for (const file of files) form.append("file", file, file.name);
    setUploading(true);
    setNotice(null);
    try {
      const result = await api<{ icons: Icon[]; job: Job }>(`${LIST}/${set.id}/icons`, {
        method: "POST",
        body: form,
      });
      await onChanged();
      const count = result.icons.length;
      setNotice({
        tone: "success",
        text: `Added ${count} icon${count === 1 ? "" : "s"}. The sprite sheet is being rebuilt.`,
      });
    } catch (caught) {
      setNotice({ tone: "error", text: toMessage(caught) });
    } finally {
      setUploading(false);
    }
  }

  const failed = set.job?.status === "failed" ? set.job.error : null;

  return (
    <Card
      title={set.name}
      description={
        <span className="flex flex-wrap items-center gap-3">
          <span className="font-mono text-xs text-neutral-500">karta-{set.slug}</span>
          <BuildStatus set={set} />
        </span>
      }
      actions={
        isAdmin ? (
          <>
            <input
              ref={input}
              type="file"
              accept=".svg,image/svg+xml"
              multiple
              className="hidden"
              aria-label={`SVG files for ${set.name}`}
              onChange={upload}
            />
            <Button busy={uploading} onClick={() => input.current?.click()}>
              {!uploading && <LuUpload className="size-4" aria-hidden />}
              Upload icons
            </Button>
            <Button onClick={onRename} aria-label={`Rename set ${set.name}`}>
              <LuPencil className="size-4" aria-hidden />
              Rename
            </Button>
            {set.slug !== "default" && (
              <Button variant="ghost" onClick={onDelete} aria-label={`Delete set ${set.name}`}>
                <LuTrash2 className="size-4" aria-hidden />
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {failed && (
        <div className="mb-3">
          <Alert title="The last build failed">{excerpt(failed, 200)}</Alert>
        </div>
      )}
      {notice && (
        <div className="mb-3">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      {set.icons.length === 0 ? (
        <p className="text-sm text-neutral-500">
          No icons yet.{isAdmin ? " Upload SVG files of at most 256 KB each." : ""}
        </p>
      ) : (
        <ul
          aria-label={`Icons in ${set.name}`}
          className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2"
        >
          {set.icons.map((icon) => (
            <li
              key={icon.id}
              className="flex items-center gap-2 rounded-md border border-neutral-200 p-2"
            >
              <SpriteIcon spriteUrl={set.spriteUrl} index={index} name={icon.name} />
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={icon.name}>
                {icon.name}
              </span>
              {isAdmin && (
                <span className="flex shrink-0">
                  <button
                    type="button"
                    className="rounded p-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
                    aria-label={`Rename icon ${icon.name}`}
                    onClick={() => onRenameIcon(icon)}
                  >
                    <LuPencil className="size-3.5" aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="rounded p-1 text-neutral-500 hover:bg-red-50 hover:text-red-700 focus-visible:outline-2 focus-visible:outline-primary-600"
                    aria-label={`Delete icon ${icon.name}`}
                    onClick={() => onDeleteIcon(icon)}
                  >
                    <LuTrash2 className="size-3.5" aria-hidden />
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function NameDialogView({
  dialog,
  onClose,
  onDone,
}: {
  dialog: NameDialog;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const initial =
    dialog.kind === "new-set"
      ? ""
      : dialog.kind === "rename-set"
        ? dialog.set.name
        : dialog.icon.name;
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const title =
    dialog.kind === "new-set"
      ? "New sprite set"
      : dialog.kind === "rename-set"
        ? `Rename “${dialog.set.name}”`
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
        await api(LIST, { method: "POST", body: { name: trimmed } });
      } else if (dialog.kind === "rename-set") {
        await api(`${LIST}/${dialog.set.id}`, { method: "PATCH", body: { name: trimmed } });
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
        dialog.kind === "rename-set"
          ? `The set keeps its slug, karta-${dialog.set.slug}, so styles using it keep working.`
          : dialog.kind === "rename-icon"
            ? "Styles that use the old name show no icon until they are changed."
            : undefined
      }
      submitLabel={dialog.kind === "new-set" ? "Create" : "Rename"}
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
    </FormDialog>
  );
}
