/**
 * Deleting a user (D-082), alone or with the data that is theirs alone (D-197):
 * their personal team with its layers and files, and their maps. The dialog
 * shows what the server says would go, and sends that answer's fingerprint back,
 * so nothing goes that was not shown. A long deletion takes several requests; one
 * that stopped halfway is finished from the same dialog.
 */
import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { accessMessage, patchUser } from "../api/access.ts";
import { ApiError, api } from "../api/client.ts";
import type { PersonDataJson, PersonDeletion, UserJson } from "../api/types.ts";
import { formatBytes } from "../fields/bytes.ts";
import { Alert, Button, Checkbox, Spinner } from "../ui/index.tsx";
import { PersonWebhooks, usePersonWebhooks } from "./PersonWebhooks.tsx";

const url = (user: UserJson) => `/api/users/${encodeURIComponent(user.id)}`;
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Something that `DELETE` with the data would take along. */
const hasData = (data: PersonDataJson) =>
  data.started ||
  data.team !== null ||
  data.maps.length + data.layers.length + data.files.length + data.exports > 0;

export function DeleteUserDialog({
  user,
  onClose,
  onDone,
  onChanged,
}: {
  user: UserJson;
  onClose: () => void;
  onDone: (notice: string) => Promise<void>;
  /** The user changed without being deleted: a deletion has begun. */
  onChanged: () => Promise<unknown>;
}) {
  const [data, setData] = useState<PersonDataJson | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [withData, setWithData] = useState(user.deletionStarted);
  const [othersMaps, setOthersMaps] = useState(false);
  const hooks = usePersonWebhooks([user]);
  const [busy, setBusy] = useState<"delete" | "disable" | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const path = url(user);
  const load = useCallback(async () => {
    setData(null);
    setLoadError(null);
    // What was confirmed belongs to what was shown.
    setOthersMaps(false);
    try {
      const result = await api<{ data: PersonDataJson }>(`${path}/data`);
      setData(result.data);
      if (result.data.started) setWithData(true);
    } catch (caught) {
      setLoadError(accessMessage(caught));
    }
  }, [path]);
  useEffect(() => void load(), [load]);

  const offered = data !== null && hasData(data);
  const all = withData && offered;
  const needsMaps = all && data.otherMaps.length > 0;

  async function disable() {
    setBusy("disable");
    setError(null);
    try {
      await patchUser(user.id, {
        status: "disabled",
        ...(hooks.turnOff ? { turnOffWebhooks: true } : {}),
      });
      await onDone(`${user.name} was disabled.`);
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(null);
    }
  }

  async function deleteAlone() {
    setBusy("delete");
    setError(null);
    try {
      await api<void>(hooks.turnOff ? `${path}?turnOffWebhooks=true` : path, { method: "DELETE" });
      await onDone(`${user.name} was deleted.`);
    } catch (caught) {
      setError(accessMessage(caught));
      setBusy(null);
    }
  }

  async function deleteWithData(shown: PersonDataJson) {
    setBusy("delete");
    setError(null);
    const query = new URLSearchParams({ data: "true", fingerprint: shown.fingerprint });
    if (shown.otherMaps.length > 0) query.set("othersMaps", "true");
    if (hooks.turnOff) query.set("turnOffWebhooks", "true");
    try {
      for (;;) {
        const result = await api<PersonDeletion>(`${path}?${query}`, { method: "DELETE" });
        if (result.status === "deleted") {
          const { layers, maps, files } = result.deleted;
          await onDone(
            `${user.name} was deleted, with ${count(layers, "layer")}, ${count(maps, "map")} and ${count(files, "file")}.`,
          );
          return;
        }
        // A repeat never begins again what an admin has ended meanwhile.
        query.set("continue", "true");
        setLeft(result.left.layers + result.left.maps + result.left.files);
      }
    } catch (caught) {
      setError(accessMessage(caught));
      setLeft(null);
      setBusy(null);
      // Finished elsewhere, or ended by an admin: nothing to go on with.
      if (caught instanceof ApiError && ["user_not_found", "deletion_ended"].includes(caught.code))
        setWithData(false);
      await Promise.all([load(), onChanged()]);
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 flex max-h-[calc(100vh-2rem)] w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            Delete {user.name}?
          </Dialog.Title>
          <div className="mt-2 min-h-0 space-y-3 overflow-y-auto">
            {data?.started && (
              <Alert tone="info" title="This deletion is not finished">
                The account is disabled, and part of the data may be gone. Below is what is left.
                Delete again to go on. Enabling the user ends the deletion, but brings nothing back.
              </Alert>
            )}
            <Dialog.Description render={<div />} className="space-y-2 text-sm text-neutral-600">
              {all ? (
                <p>
                  Their account, their personal team and everything listed below are deleted. They
                  are signed out at once. This cannot be undone.
                </p>
              ) : (
                <p>
                  Their maps stay, without an owner, for admins to edit. Their personal keys stop
                  reading. This cannot be undone.
                </p>
              )}
              {!all && data?.team && (
                <p>
                  Their personal team {data.team.name} stays, with its layers and files. You can
                  delete it under Teams.
                </p>
              )}
              {user.status === "active" && (
                <p>Disabling keeps the account, so it can be enabled again.</p>
              )}
            </Dialog.Description>
            {!data && !loadError && <Spinner label="Looking at their data" />}
            {loadError && (
              <Alert title="Their data could not be looked up">
                {loadError} You can delete the account alone.
              </Alert>
            )}
            {offered && (
              <Checkbox
                checked={withData}
                onCheckedChange={setWithData}
                disabled={busy !== null}
                label="Also delete their personal team’s data and their maps"
              />
            )}
            {all && <WhatGoes data={data} />}
            {needsMaps && (
              <div className="space-y-2">
                <Section
                  title={`${count(data.otherMaps.length, "map")} of other people ${data.otherMaps.length === 1 ? "loses" : "lose"} layers`}
                >
                  {data.otherMaps.map((map) => (
                    <li key={map.id}>
                      {map.title} ({map.owner ? map.owner.name : "no owner"}):{" "}
                      {map.layers.map((layer) => layer.title).join(", ")}
                    </li>
                  ))}
                </Section>
                <Checkbox
                  checked={othersMaps}
                  onCheckedChange={setOthersMaps}
                  disabled={busy !== null}
                  label="These maps may lose the layers"
                />
              </div>
            )}
            <PersonWebhooks state={hooks} disabled={busy !== null} />
            {left !== null && (
              <p role="status" className="text-sm text-neutral-600">
                Still deleting: {count(left, "item")} left. Keep this open.
              </p>
            )}
            {error && <Alert>{error}</Alert>}
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button variant="secondary" />} disabled={busy !== null}>
              Cancel
            </Dialog.Close>
            {user.status === "active" && !data?.started && (
              <Button
                busy={busy === "disable"}
                disabled={busy !== null || hooks.loading}
                onClick={() => void disable()}
              >
                Disable instead
              </Button>
            )}
            <Button
              variant="danger"
              busy={busy === "delete"}
              disabled={
                busy !== null ||
                (!data && !loadError) ||
                (needsMaps && !othersMaps) ||
                hooks.loading
              }
              onClick={() => void (all ? deleteWithData(data) : deleteAlone())}
            >
              {all ? "Delete user and data" : "Delete user"}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-sm font-medium text-neutral-900">{title}</h3>
      <ul
        aria-label={title}
        className="mt-1 max-h-32 list-disc overflow-y-auto pl-5 text-sm break-words text-neutral-700"
      >
        {children}
      </ul>
    </section>
  );
}

/** What goes, then what stays although one could think it goes. */
function WhatGoes({ data }: { data: PersonDataJson }) {
  const { team, layers, maps, files, stays } = data;
  const isPublic = [...layers, ...maps].some((item) => item.visibility === "public");
  const keys = maps.reduce((sum, map) => sum + map.keys, 0);
  const more = [
    data.attachments.count > 0 &&
      `${count(data.attachments.count, "photo or document", "photos and documents")} on these layers (${formatBytes(data.attachments.bytes)})`,
    data.loading > 0 && `${count(data.loading, "layer")} still loading, which is cancelled`,
    data.exports > 0 && count(data.exports, "export"),
    data.keys > 0 && count(data.keys, "personal key"),
  ].filter((line) => typeof line === "string");
  return (
    <div className="space-y-3">
      {team && team.otherMembers > 0 && (
        <Alert tone="info">
          {count(team.otherMembers, "other person is", "other people are")} in {team.name} and{" "}
          {team.otherMembers === 1 ? "loses" : "lose"} it too.
        </Alert>
      )}
      {(isPublic || keys > 0) && (
        <Alert tone="warning" title="Others may be using this">
          {isPublic && "Public addresses stop working, also where a map is embedded in a website. "}
          {keys > 0 && "Map keys stop working in the apps that use them."}
        </Alert>
      )}
      {layers.length > 0 && (
        <Section title={`${count(layers.length, "layer")} to delete`}>
          {layers.map((layer) => (
            <li key={layer.id}>
              {layer.title}
              {layer.visibility === "public" && ", public"}
              {layer.sourceType === "postgis_table" && " (its table stays in the database)"}
              {layer.readers.length > 0 && `, also read by ${layer.readers.join(", ")}`}
            </li>
          ))}
        </Section>
      )}
      {maps.length > 0 && (
        <Section title={`${count(maps.length, "map")} to delete`}>
          {maps.map((map) => (
            <li key={map.id}>
              {map.title}
              {map.visibility === "public" && ", public"}
              {map.keys > 0 && `, ${count(map.keys, "map key")}`}
              {map.teams.length > 0 && `, shared with ${map.teams.join(", ")}`}
            </li>
          ))}
        </Section>
      )}
      {files.length > 0 && (
        <Section
          title={`${count(files.length, "uploaded file")} to delete (${formatBytes(data.fileBytes)})`}
        >
          {files.map((file) => (
            <li key={file.id}>
              {file.filename}
              {file.pending && " (still uploading)"}
            </li>
          ))}
        </Section>
      )}
      {more.length > 0 && (
        <Section title="Also deleted">
          {more.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </Section>
      )}
      {stays.length > 0 && (
        <Section
          title={`${count(stays.length, "layer")} that ${stays.length === 1 ? "stays" : "stay"}`}
        >
          {stays.map((layer) => (
            <li key={layer.id}>
              {layer.title}:{" "}
              {layer.reason === "managed"
                ? `also managed by ${layer.teams.join(", ")}`
                : "no team manages it"}
            </li>
          ))}
        </Section>
      )}
    </div>
  );
}
