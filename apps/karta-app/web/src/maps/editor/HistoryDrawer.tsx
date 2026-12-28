/**
 * The History drawer of the map editor (D-217): the versions of the map, newest
 * first, paged with "Load more". A version opens as the visitor's page in a tab of
 * its own, gets a name, which keeps it, is restored, or is deleted for good (D-228).
 * The restore itself is the editor's: it changes the draft.
 */
import { useEffect, useRef, useState } from "react";
import useSWRInfinite from "swr/infinite";
import { ApiError, api } from "../../api/client.ts";
import type { MapVersion, MapVersionsPage, NamedLayer } from "../../api/types.ts";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  FormDialog,
  TableSkeleton,
  TextField,
} from "../../ui/index.tsx";
import { toast } from "../../ui/toast.tsx";
import { UNSEEN_LAYER } from "../layerNames.ts";
import {
  layersToOpen,
  MAX_VERSION_NAME,
  sameMinute,
  versionLabel,
  versionMessage,
  versionsUrl,
  versionTime,
  versionUrl,
} from "./versions.ts";

const SMALL = "px-2! py-1!";

export function HistoryDrawer({
  mapId,
  revision,
  hasVisitors,
  dirty,
  saving,
  chosenPicture = false,
  onRestore,
}: {
  mapId: string;
  /** The saved map's: a new one means a new version. */
  revision: number;
  /** The map is public, or open to who has its key. */
  hasVisitors: boolean;
  /** The draft has unsaved changes. */
  dirty: boolean;
  /** A save is under way: a restore now would only conflict with it. */
  saving: boolean;
  /** The map's thumbnail is one that someone chose: a restore takes it off (D-230). */
  chosenPicture?: boolean | undefined;
  /**
   * Restores a version, showing visitors the private layers in `openLayers`, by id.
   * Rejects with what the dialog should say.
   */
  onRestore: (version: MapVersion, openLayers?: string[]) => Promise<void>;
}) {
  const { data, error, size, setSize, isLoading, isValidating, mutate } = useSWRInfinite<
    MapVersionsPage,
    ApiError
  >(
    (index, previous: MapVersionsPage | null) => {
      if (index === 0) return versionsUrl(mapId);
      return previous?.next ? versionsUrl(mapId, previous.next) : null;
    },
    { revalidateOnFocus: false },
  );
  const versions = data?.flatMap((page) => page.versions) ?? [];
  /** Saved within one minute of another: their times are shown to the second. */
  const close = sameMinute(versions);
  const timeOf = (version: MapVersion | null) =>
    version ? versionTime(version.createdAt, close.has(version.id)) : "—";
  const loadingMore = isValidating && data !== undefined && size > data.length;

  const listed = useRef(revision);
  useEffect(() => {
    if (listed.current === revision) return;
    listed.current = revision;
    void mutate();
  }, [revision, mutate]);

  // "Load more" may go away: the focus moves on to the first version that came.
  const list = useRef<HTMLUListElement>(null);
  const before = useRef<number | null>(null);
  useEffect(() => {
    if (before.current === null || versions.length <= before.current) return;
    (list.current?.children[before.current] as HTMLElement | undefined)?.focus();
    before.current = null;
  }, [versions.length]);

  const [restoring, setRestoring] = useState<MapVersion | null>(null);
  /** Private layers that visitors would see: the restore asks again, with their names. */
  const [opening, setOpening] = useState<NamedLayer[] | null>(null);
  // Read out as it comes, and a second Enter doesn't agree to it.
  const question = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (opening) question.current?.focus();
  }, [opening]);
  const [naming, setNaming] = useState<MapVersion | null>(null);
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState<MapVersion | null>(null);
  /** The version beside the one that was just deleted, whose buttons are gone with it. */
  const gone = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function failed(cause: unknown) {
    setProblem(versionMessage(cause));
    if (cause instanceof ApiError && cause.code === "version_not_found") void mutate();
  }

  async function restore() {
    if (!restoring) return;
    setBusy(true);
    setProblem(null);
    try {
      await (opening
        ? onRestore(
            restoring,
            opening.map((layer) => layer.id),
          )
        : onRestore(restoring));
      setRestoring(null);
    } catch (cause) {
      const layers = layersToOpen(cause);
      if (layers) setOpening(layers);
      else failed(cause);
    } finally {
      setBusy(false);
    }
  }

  async function saveName() {
    if (!naming) return;
    setBusy(true);
    setProblem(null);
    try {
      const { version } = await api<{ version: Pick<MapVersion, "id" | "name"> }>(
        versionUrl(mapId, naming.id),
        { method: "PATCH", body: { name: name.trim() || null } },
      );
      setNaming(null);
      toast.success(version.name ? "The version is named, and is kept." : "The name was removed.");
      void mutate(
        (pages) =>
          pages?.map((page) => ({
            ...page,
            versions: page.versions.map((item) =>
              item.id === naming.id ? { ...item, name: version.name } : item,
            ),
          })),
        { revalidate: false },
      );
    } catch (cause) {
      failed(cause);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    setProblem(null);
    try {
      await api(versionUrl(mapId, deleting.id), { method: "DELETE" });
      const at = versions.findIndex((item) => item.id === deleting.id);
      gone.current = (versions[at + 1] ?? versions[at - 1])?.id ?? null;
      setDeleting(null);
      toast.success("The version was deleted.");
      void mutate(
        (pages) =>
          pages?.map((page) => ({
            ...page,
            versions: page.versions.filter((item) => item.id !== deleting.id),
          })),
        { revalidate: false },
      );
    } catch (cause) {
      failed(cause);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="text-neutral-600">
        Every save is kept here. Beyond the newest 50, versions older than 30 days are deleted. Name
        a version to keep it, or delete one that shouldn't be kept.
      </p>
      {isLoading && !data ? (
        <TableSkeleton label="Loading versions" columns={2} framed={false} />
      ) : error && !data ? (
        <Alert title="The versions could not be loaded">{versionMessage(error)}</Alert>
      ) : versions.length === 0 ? (
        <p className="text-neutral-600">
          No versions yet. The next save keeps the map as it was before it, and as it is after.
        </p>
      ) : (
        <>
          <ul
            ref={list}
            aria-label="Versions, newest first"
            className="divide-y divide-neutral-200 border-y border-neutral-200"
          >
            {versions.map((version) => (
              <Row
                key={version.id}
                version={version}
                exact={close.has(version.id)}
                saving={saving}
                onRestore={() => {
                  setProblem(null);
                  setOpening(null);
                  setRestoring(version);
                }}
                onName={() => {
                  setProblem(null);
                  setName(version.name ?? "");
                  setNaming(version);
                }}
                onDelete={() => {
                  setProblem(null);
                  gone.current = null;
                  setDeleting(version);
                }}
              />
            ))}
          </ul>
          {error && <Alert>{versionMessage(error)}</Alert>}
          {data?.at(-1)?.next && (
            <div className="flex justify-center">
              <Button
                busy={loadingMore}
                focusableWhenDisabled
                onClick={() => {
                  before.current = versions.length;
                  void setSize(data.length + 1);
                }}
              >
                Load more
              </Button>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={restoring !== null}
        onOpenChange={(open) => !open && !busy && setRestoring(null)}
        title="Restore this version?"
        confirmLabel={opening ? "Restore and show them" : "Restore"}
        tone={opening ? "danger" : "primary"}
        busy={busy}
        onConfirm={() => void restore()}
      >
        <div className="space-y-2">
          <p>
            This saves the map as it was on {timeOf(restoring)}. Sharing and the address stay as
            they are.
          </p>
          <p>
            Layers keep the data and the styles they have now: a colour that was changed in a
            layer's own style doesn't come back.
          </p>
          {opening && (
            <div ref={question} tabIndex={-1} className="outline-none">
              <p className="font-medium text-neutral-900">
                Everyone who can open this map will see the data of these private layers, at every
                zoom and over their whole extent:
              </p>
              <ul
                aria-label="Private layers"
                className="mt-1 list-disc space-y-1 pl-5 text-neutral-800"
              >
                {opening.map((layer) => (
                  <li key={layer.id}>{layer.title ?? UNSEEN_LAYER}</li>
                ))}
              </ul>
              <p className="mt-2">They stay private everywhere else.</p>
            </div>
          )}
          {chosenPicture && (
            <p>
              The picture you chose for this map is removed, because it may show what the earlier
              version did not have. Choose it again afterwards.
            </p>
          )}
          {hasVisitors && <p>Visitors see it at once.</p>}
          {dirty && <p>Undo brings your unsaved changes back.</p>}
          {problem && <Alert title="The version could not be restored">{problem}</Alert>}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && !busy && setDeleting(null)}
        title="Delete this version?"
        confirmLabel="Delete version"
        tone="danger"
        busy={busy}
        finalFocus={() =>
          [...(list.current?.children ?? [])].find(
            (row): row is HTMLElement =>
              row instanceof HTMLElement && row.dataset.version === gone.current,
          ) ?? true
        }
        onConfirm={() => void remove()}
      >
        <div className="space-y-2">
          <p>
            {/* Always to the second: two saves of one minute must not look the same here. */}
            This deletes{" "}
            {deleting
              ? `${versionLabel(deleting, true)}${
                  deleting.name ? `, saved on ${versionTime(deleting.createdAt, true)},` : ""
                }`
              : "the version"}{" "}
            for good. It can't be undone.
          </p>
          <p>The map itself stays as it is.</p>
          <p>A picture that only this version uses is deleted a day later.</p>
          {problem && <Alert title="The version could not be deleted">{problem}</Alert>}
        </div>
      </ConfirmDialog>
      <FormDialog
        open={naming !== null}
        onOpenChange={(open) => !open && !busy && setNaming(null)}
        title="Name this version"
        description={`From ${timeOf(naming)}. A version with a name is kept until you remove the name.`}
        submitLabel="Save name"
        busy={busy}
        submitDisabled={name.trim() === (naming?.name ?? "")}
        onSubmit={() => void saveName()}
      >
        {/* The dialog focuses it. With autoFocus the focus would not come back to the row. */}
        <TextField
          label="Name"
          description={naming?.name ? "Leave it empty to remove the name." : undefined}
          value={name}
          maxLength={MAX_VERSION_NAME}
          error={problem ?? undefined}
          onChange={(event) => setName(event.target.value)}
        />
      </FormDialog>
    </div>
  );
}

function Row({
  version,
  exact,
  saving,
  onRestore,
  onName,
  onDelete,
}: {
  version: MapVersion;
  /** Another version of the list has the same minute. */
  exact: boolean;
  saving: boolean;
  onRestore: () => void;
  onName: () => void;
  onDelete: () => void;
}) {
  const { id, name, createdAt, by, current } = version;
  const label = versionLabel(version, exact);
  const time = <time dateTime={createdAt}>{versionTime(createdAt, exact)}</time>;
  return (
    <li
      tabIndex={-1}
      data-version={id}
      className="space-y-1 py-2.5 focus-visible:outline-2 focus-visible:outline-primary-600"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 font-medium break-words text-neutral-900">{name ?? time}</p>
        {current && (
          <Badge tone="green" title="The map as it is saved now">
            Current
          </Badge>
        )}
      </div>
      <p className="text-xs break-words text-neutral-600">
        {name && <>{time} · </>}
        {by ? by.name : "Changed outside the editor, or by someone since deleted"}
      </p>
      <div className="-ml-2 flex flex-wrap gap-1">
        {/* A link, not a button: no browser takes it for a pop-up. */}
        <a
          href={`/preview/${encodeURIComponent(id)}`}
          target="_blank"
          rel="noopener"
          aria-label={`View ${label} in a new tab`}
          className="inline-flex items-center rounded-md px-2 py-1 font-medium text-neutral-700 hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
        >
          View
        </a>
        {!current && (
          <Button
            variant="ghost"
            className={SMALL}
            disabled={saving}
            aria-label={`Restore ${label}`}
            onClick={onRestore}
          >
            Restore
          </Button>
        )}
        <Button
          variant="ghost"
          className={SMALL}
          aria-label={`${name ? "Rename" : "Name"} ${label}`}
          onClick={onName}
        >
          {name ? "Rename" : "Name"}
        </Button>
        {/* Not the current one: that is the map, and it stays (D-228). */}
        {!current && (
          <Button
            variant="ghost"
            className={SMALL}
            aria-label={`Delete this version: ${label}`}
            onClick={onDelete}
          >
            Delete this version
          </Button>
        )}
      </div>
    </li>
  );
}
