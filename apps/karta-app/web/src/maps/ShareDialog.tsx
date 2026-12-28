/**
 * Map editor › Share (D-071 to D-073, D-133): the teams it is shared with, the
 * map's visibility, its viewer link, its map keys and an embed snippet. A
 * non-admin owner sees the teams and the link, and the visibility where they may change it (D-170). Visibility is changed at once with its
 * own request; it is not part of the editor's draft. Links use the saved
 * slug, since an unsaved one does not work yet.
 */
import { Dialog } from "@base-ui/react/dialog";
import { type FormEvent, useState } from "react";
import { LuExternalLink, LuPlus, LuX } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import {
  EMPTY_KEY_FORM,
  expiryText,
  type KeyFormErrors,
  KeyFormFields,
  type KeyFormState,
  KeyStatusBadge,
  keyFormBody,
  keyHint,
  RevokeKeyDialog,
  SecretOnce,
  toMessage,
} from "../access/keys.tsx";
import { ListingField } from "../access/ListingField.tsx";
import { useLayerPermissions } from "../api/access.ts";
import { type ApiError, api } from "../api/client.ts";
import type {
  ApiKey,
  CreatedApiKey,
  KartaMap,
  MapTeamChoice,
  MapVisibility,
} from "../api/types.ts";
import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  CopyField,
  Radio,
  RadioGroup,
  Saving,
  Spinner,
  Tooltip,
} from "../ui/index.tsx";
import { layerNames, UNSEEN_LAYER } from "./layerNames.ts";
import { isMapsList } from "./list.ts";
import { mapMessage } from "./messages.ts";
import { embedSnippet, keyLink, viewerUrl } from "./share.ts";

export const mapKeysUrl = (mapId: string) =>
  `/api/api-keys?kind=map&mapId=${encodeURIComponent(mapId)}`;

export function ShareDialog({
  open,
  onOpenChange,
  map,
  draftSlug,
  onMapChange,
  canAdminister = true,
  withdrawOnly = null,
  origin = window.location.origin,
}: {
  /** Admins share every way; a non-admin owner with teams (D-133), and publicly where the map says so (D-170). */
  canAdminister?: boolean;
  /**
   * The owner can only make this public map private now (D-170): only admins can
   * change it, or it has closed layers to remove first.
   */
  withdrawOnly?: "locked" | "closed" | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The saved map. */
  map: KartaMap;
  /** The slug in the editor's draft, to say when it differs from the saved one. */
  draftSlug: string;
  onMapChange: (map: KartaMap) => void;
  origin?: string;
}) {
  const [created, setCreated] = useState<CreatedApiKey | null>(null);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        // The secret is shown once: closing the dialog forgets it.
        if (!next) setCreated(null);
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 max-h-[calc(100vh-2rem)] w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl">
          <div className="flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-base font-semibold text-neutral-900">
                Share “{map.title}”
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-sm text-neutral-600">
                {canAdminister
                  ? "Share it with teams, make it public, or give out keys for it. Viewers see the saved map."
                  : withdrawOnly
                    ? withdrawOnly === "closed"
                      ? "Remove the layers visitors no longer see, and save, before you share it with teams. You can make it private now."
                      : "Only admins can change this map now, but you can make it private."
                    : map.canMakePublic
                      ? "Share it with teams that can read every layer on it, or make it public. Viewers see the saved map."
                      : "Share it with teams that can read every layer on it. Viewers see the saved map."}
              </Dialog.Description>
            </div>
            <Tooltip label="Close">
              <Dialog.Close render={<Button variant="ghost" aria-label="Close" />}>
                <LuX className="size-4" aria-hidden />
              </Dialog.Close>
            </Tooltip>
          </div>
          {draftSlug.trim() !== map.slug && (
            <div className="mt-4">
              <Alert tone="info">
                The slug was changed in the editor but not saved. These links use the saved slug,{" "}
                <code className="font-mono">{map.slug}</code>, until you save. After that, links
                with the old slug stop working.
              </Alert>
            </div>
          )}
          <div className="mt-5 space-y-6">
            {withdrawOnly === null && (
              <TeamsSection
                map={map}
                canAdminister={canAdminister}
                open={open}
                onMapChange={onMapChange}
              />
            )}
            {map.takenDown && !canAdminister && (
              <Alert tone="info">
                An admin made this map private. Only an admin can make it public again.
              </Alert>
            )}
            {(map.canMakePublic || withdrawOnly !== null) && (
              <VisibilitySection
                map={map}
                canAdminister={canAdminister}
                onMapChange={onMapChange}
              />
            )}
            <LinkSection map={map} origin={origin} canAdminister={canAdminister} />
            {canAdminister && (
              <KeysSection map={map} origin={origin} created={created} onCreated={setCreated} />
            )}
            {(canAdminister || map.visibility === "public") && (
              <EmbedSection map={map} origin={origin} created={created} />
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const id = `share-${title.toLowerCase().replace(/\W+/g, "-")}`;
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h3 id={id} className="text-sm font-semibold text-neutral-900">
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * Teams (D-133): a checkbox per team. An admin sharing with a team that
 * can't read some layers confirms first, since the team then reads them whole
 * through the map; a non-admin owner can share only with teams that read them all.
 */
function TeamsSection({
  map,
  canAdminister,
  open,
  onMapChange,
}: {
  map: KartaMap;
  canAdminister: boolean;
  open: boolean;
  onMapChange: (map: KartaMap) => void;
}) {
  const { mutate } = useSWRConfig();
  const key = open ? `/api/maps/${encodeURIComponent(map.id)}/teams` : null;
  const {
    data,
    error: loadError,
    mutate: reload,
  } = useSWR<{ teams: MapTeamChoice[] }, ApiError>(key);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<MapTeamChoice | null>(null);

  async function change(team: MapTeamChoice, share: boolean, grantLayers = false) {
    setBusy(team.id);
    setError(null);
    try {
      const path = `/api/maps/${encodeURIComponent(map.id)}/teams/${encodeURIComponent(team.id)}`;
      const result = await api<{ map: KartaMap }>(
        path,
        share
          ? { method: "PUT", body: grantLayers ? { grantLayers: true } : {} }
          : { method: "DELETE" },
      );
      onMapChange(result.map);
      void mutate(isMapsList);
      await reload();
      setConfirm(null);
    } catch (caught) {
      setError(toMessage(caught));
      setConfirm(null);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Section title="Teams">
      <p className="text-xs text-neutral-600">
        Members of a team see the map in their list and open it with their own account. They read
        each layer as their teams allow, row rules included.
      </p>
      {loadError && <Alert>{loadError.message}</Alert>}
      {!data && !loadError && (
        <p className="flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Loading teams…
        </p>
      )}
      {data && data.teams.length === 0 && (
        <p className="text-sm text-neutral-600">There are no teams yet.</p>
      )}
      {data && data.teams.length > 0 && (
        <ul
          aria-label="Teams"
          className="divide-y divide-neutral-200 rounded-md border border-neutral-200"
        >
          {data.teams.map((team) => {
            const shared = team.shared !== null;
            // Those the share doesn't open either: added, or no longer allowed, since it was made.
            const missing = team.unreadable.filter(
              (layer) => !team.granted.some((item) => item.id === layer.id),
            );
            const blocked = !shared && !canAdminister && team.unreadable.length > 0;
            return (
              <li key={team.id} className="flex items-start gap-3 p-3">
                <Checkbox
                  className="min-w-0 flex-1"
                  checked={shared}
                  disabled={busy !== null || blocked}
                  onCheckedChange={() => {
                    if (shared) void change(team, false);
                    else if (canAdminister && team.unreadable.length > 0) setConfirm(team);
                    else void change(team, true);
                  }}
                  label={<span className="font-medium text-neutral-900">{team.name}</span>}
                  description={
                    shared && (team.granted.length > 0 || missing.length > 0)
                      ? [
                          team.granted.length > 0 &&
                            `Reads ${layerNames(team.granted)} through this map, which it can't on its own.`,
                          missing.length > 0 && `Can't read ${layerNames(missing)}.`,
                        ]
                          .filter(Boolean)
                          .join(" ")
                      : shared
                        ? "Shared. Reads the layers as the team's permissions allow."
                        : blocked
                          ? `Can't read ${layerNames(team.unreadable)}. Only an admin can share the map with this team.`
                          : team.unreadable.length > 0
                            ? `Can't read ${layerNames(team.unreadable)} on its own.`
                            : "Reads every layer on this map."
                  }
                />
                {shared && canAdminister && missing.length > 0 && (
                  <Button
                    className="px-2 py-1 text-xs"
                    aria-label={`Grant ${team.name} ${layerNames(missing)}`}
                    disabled={busy !== null}
                    onClick={() => setConfirm({ ...team, unreadable: missing })}
                  >
                    Grant
                  </Button>
                )}
                {busy === team.id && <Spinner className="size-3.5 text-neutral-500" />}
                <Saving show={busy === team.id} />
              </li>
            );
          })}
        </ul>
      )}
      {error && <Alert>{error}</Alert>}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(next) => !next && busy === null && setConfirm(null)}
        title={`Share with ${confirm?.name ?? "this team"}?`}
        confirmLabel="Share and grant these layers"
        tone="danger"
        busy={busy !== null}
        onConfirm={() => confirm && void change(confirm, true, true)}
      >
        <p>
          {confirm?.name} can't read these layers now. Through this map, its members will read them
          whole:
        </p>
        <ul aria-label="Layers the share grants" className="mt-2 list-disc space-y-1 pl-5">
          {confirm?.unreadable.map((layer) => (
            <li key={layer.id}>{layer.title ?? UNSEEN_LAYER}</li>
          ))}
        </ul>
        <p className="mt-2">
          Only admins can change the map while it is shared this way. Layers the team already reads
          keep its row rules.
        </p>
      </ConfirmDialog>
    </Section>
  );
}

function VisibilitySection({
  map,
  canAdminister,
  onMapChange,
}: {
  map: KartaMap;
  /** Only admins may read the row rules a public map bypasses; the server refuses others then. */
  canAdminister: boolean;
  onMapChange: (map: KartaMap) => void;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmPublic, setConfirmPublic] = useState(false);
  const privateLayers = map.layers.filter((item) => item.layer.visibility === "private");

  async function change(visibility: MapVisibility) {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ map: KartaMap }>(
        `/api/maps/${encodeURIComponent(map.id)}/visibility`,
        { method: "POST", body: { visibility } },
      );
      onMapChange(result.map);
      void mutate(isMapsList);
      setConfirmPublic(false);
    } catch (caught) {
      setError(mapMessage(caught));
      setConfirmPublic(false);
    } finally {
      setBusy(false);
    }
  }

  const options: { value: MapVisibility; label: string; help: string }[] = [
    {
      value: "private",
      label: "Private",
      help: "Only signed-in people who may see it, or people with a key, can open it.",
    },
    {
      value: "public",
      label: "Public",
      help: "Anyone with the link can open it, without signing in.",
    },
  ];

  return (
    <Section title="Visibility">
      <div aria-busy={busy || undefined}>
        <RadioGroup
          aria-label="Visibility"
          value={map.visibility}
          disabled={busy}
          onValueChange={(value) => {
            if (value === "public") setConfirmPublic(true);
            else void change("private");
          }}
          className="grid gap-2 sm:grid-cols-2"
        >
          {options.map((option) => (
            <Radio
              key={option.value}
              variant="card"
              value={option.value}
              label={option.label}
              description={option.help}
            />
          ))}
        </RadioGroup>
        <div className="mt-2">
          <Saving show={busy} />
        </div>
      </div>
      {busy && !confirmPublic && (
        <p className="flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Saving…
        </p>
      )}
      {error && <Alert>{error}</Alert>}
      {map.visibility === "public" && (
        <ListingField
          what="map"
          listed={map.listed === true}
          canAdminister={canAdminister}
          onChange={async (listed) => {
            const result = await api<{ map: KartaMap }>(
              `/api/maps/${encodeURIComponent(map.id)}/listing`,
              { method: "PUT", body: { listed } },
            );
            onMapChange(result.map);
            void mutate(isMapsList);
          }}
        />
      )}
      <ConfirmDialog
        open={confirmPublic}
        onOpenChange={(next) => !next && !busy && setConfirmPublic(false)}
        title="Make this map public?"
        confirmLabel="Make public"
        busy={busy}
        onConfirm={() => change("public")}
      >
        <p>Anyone with the link can open the map and read the tiles of every layer on it.</p>
        {privateLayers.length > 0 ? (
          <>
            <p className="mt-2">
              These private layers become readable through this map, at every zoom and over their
              whole extent:
            </p>
            <ul aria-label="Private layers" className="mt-1 list-disc pl-5 text-neutral-800">
              {privateLayers.map((item) => (
                <li key={item.layerId}>
                  {item.layer.title ?? UNSEEN_LAYER}
                  {confirmPublic && canAdminister && <LayerRowRules layerId={item.layerId} />}
                </li>
              ))}
            </ul>
            <p className="mt-2">
              They stay private everywhere else.
              {canAdminister &&
                " Row rules do not apply through a public map: it reads its layers whole."}
            </p>
          </>
        ) : (
          <p className="mt-2">All its layers are public already.</p>
        )}
        <p className="mt-2">Layers added to the map later become readable through it too.</p>
        {!canAdminister && (
          <p className="mt-2">
            While it is public, you can change the map only as long as you may make every layer on
            it public.
          </p>
        )}
      </ConfirmDialog>
    </Section>
  );
}

/** The row rules a public map bypasses on one private layer (D-085). */
function LayerRowRules({ layerId }: { layerId: string }) {
  const { data } = useLayerPermissions(layerId);
  const rules = data?.permissions.filter((permission) => permission.rowFilter !== null) ?? [];
  if (rules.length === 0) return null;
  return (
    <ul aria-label="Row rules bypassed" className="list-[circle] pl-5 text-xs text-neutral-600">
      {rules.map((permission) => (
        <li key={permission.id}>
          {permission.teamName} reads only rows where {permission.rowFilterText}
        </li>
      ))}
    </ul>
  );
}

function LinkSection({
  map,
  origin,
  canAdminister,
}: {
  map: KartaMap;
  origin: string;
  canAdminister: boolean;
}) {
  const url = viewerUrl(origin, map.slug);
  return (
    <Section title="Link">
      <CopyField
        label="Viewer link"
        // A private map's link shows where a key goes; the viewer takes an empty one for none.
        value={map.visibility === "public" ? url : keyLink(origin, map.slug, "")}
        description={
          map.visibility === "public"
            ? "Anyone with this link can open the map. It needs no key."
            : `Signed-in people who may see this map can open the link as it is. For anyone else, add a key for this map at the end: ${canAdminister ? "make one below" : "an admin can make one"}. Never use a personal API key, which gives others your access.`
        }
      />
      {map.visibility === "public" && (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-sm text-link hover:underline"
        >
          Open the viewer
          <LuExternalLink className="size-3.5" aria-hidden />
        </a>
      )}
    </Section>
  );
}

function KeysSection({
  map,
  origin,
  created,
  onCreated,
}: {
  map: KartaMap;
  origin: string;
  created: CreatedApiKey | null;
  onCreated: (created: CreatedApiKey | null) => void;
}) {
  const { mutate: globalMutate } = useSWRConfig();
  const listUrl = mapKeysUrl(map.id);
  const { data, error, isLoading, mutate } = useSWR<{ keys: ApiKey[] }, ApiError>(listUrl);
  const [form, setForm] = useState<KeyFormState | null>(null);
  const [errors, setErrors] = useState<KeyFormErrors>({});
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [toRevoke, setToRevoke] = useState<ApiKey | null>(null);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!form || busy) return;
    const checked = keyFormBody(form);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    setCreateError(null);
    try {
      const result = await api<CreatedApiKey>(`/api/maps/${encodeURIComponent(map.id)}/keys`, {
        method: "POST",
        body: checked.body,
      });
      onCreated(result);
      setForm(null);
      await mutate((current) => ({ keys: [result.key, ...(current?.keys ?? [])] }), {
        revalidate: false,
      });
      void globalMutate(isMapsList);
    } catch (caught) {
      setCreateError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const keys = data?.keys ?? [];
  return (
    <Section title="Keys for this map">
      <p className="text-sm text-neutral-600">
        A key opens this map, even while it is private, and reads its layers in other clients. Give
        each person or site its own key, so you can revoke one without the others.
      </p>

      {created && (
        <SecretOnce secret={created.secret}>
          <CopyField
            label="Key link"
            value={keyLink(origin, map.slug, created.secret)}
            description="Opens the map with this key. The key is in the part after #, which is not sent to servers."
          />
          <Button onClick={() => onCreated(null)}>Done</Button>
        </SecretOnce>
      )}

      {isLoading ? (
        <div className="flex justify-center py-4">
          <Spinner label="Loading keys" />
        </div>
      ) : error ? (
        <Alert title="The keys could not be loaded">{error.message}</Alert>
      ) : keys.length === 0 ? (
        <p className="text-sm text-neutral-500">No keys yet.</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Keys for this map</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Name
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Key
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Status
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Expires
                </th>
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {keys.map((key) => (
                <tr key={key.id} aria-label={key.name}>
                  <td className="py-2 pr-3 font-medium text-neutral-900">{key.name}</td>
                  <td className="py-2 pr-3 font-mono text-xs text-neutral-700">{keyHint(key)}</td>
                  <td className="py-2 pr-3">
                    <KeyStatusBadge status={key.status} />
                  </td>
                  <td className="py-2 pr-3 text-neutral-700">{expiryText(key)}</td>
                  <td className="py-2 text-right">
                    {key.status !== "revoked" && (
                      <Button
                        variant="ghost"
                        aria-label={`Revoke ${key.name}`}
                        onClick={() => setToRevoke(key)}
                      >
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {form ? (
        <form
          noValidate
          onSubmit={create}
          aria-label="New key"
          className="space-y-3 rounded-md border border-neutral-200 p-3"
        >
          <KeyFormFields
            form={form}
            onChange={setForm}
            errors={errors}
            nameDescription="Who or what it is for, e.g. “Partner site”."
          />
          {createError && <Alert>{createError}</Alert>}
          <div className="flex justify-end gap-2">
            <Button
              disabled={busy}
              onClick={() => {
                setForm(null);
                setErrors({});
                setCreateError(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" busy={busy}>
              Create key
            </Button>
          </div>
        </form>
      ) : (
        <Button onClick={() => setForm(EMPTY_KEY_FORM)}>
          <LuPlus className="size-4" aria-hidden />
          New key
        </Button>
      )}

      <RevokeKeyDialog
        apiKey={toRevoke}
        onClose={() => setToRevoke(null)}
        onRevoked={async (revoked) => {
          setToRevoke(null);
          await mutate(
            (current) =>
              current
                ? { keys: current.keys.map((key) => (key.id === revoked.id ? revoked : key)) }
                : current,
            { revalidate: false },
          );
          void globalMutate(isMapsList);
        }}
      />
    </Section>
  );
}

function EmbedSection({
  map,
  origin,
  created,
}: {
  map: KartaMap;
  origin: string;
  created: CreatedApiKey | null;
}) {
  let content: React.ReactNode;
  if (created) {
    content = (
      <CopyField
        label="Embed code with the new key"
        multiline
        value={embedSnippet(keyLink(origin, map.slug, created.secret, true), map.title)}
        description="Anyone who can see the page's source can copy the key from it."
      />
    );
  } else if (map.visibility === "public") {
    content = (
      <CopyField
        label="Embed code"
        multiline
        value={embedSnippet(viewerUrl(origin, map.slug, true), map.title)}
        description="Paste it into a web page to show the map there."
      />
    );
  } else {
    content = (
      <p className="text-sm text-neutral-600">
        Make the map public to embed it, or create a key: the embed code with the key then appears
        here.
      </p>
    );
  }
  return <Section title="Embed">{content}</Section>;
}
