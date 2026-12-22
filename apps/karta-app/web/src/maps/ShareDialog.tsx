/**
 * Map editor › Share (D-071 to D-073, D-133): the roles it is shared with, the
 * map's visibility, its viewer link, its map keys and an embed snippet. A
 * non-admin owner sees the roles and the link only. Visibility is changed at once with its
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
  KeyFormFields,
  type KeyFormState,
  KeyStatusBadge,
  keyFormBody,
  keyHint,
  RevokeKeyDialog,
  SecretOnce,
  toMessage,
} from "../access/keys.tsx";
import { useLayerPermissions } from "../api/access.ts";
import { type ApiError, api } from "../api/client.ts";
import type {
  ApiKey,
  CreatedApiKey,
  KartaMap,
  MapRoleChoice,
  MapVisibility,
} from "../api/types.ts";
import { cx } from "../layers/shared.tsx";
import { Alert, Button, ConfirmDialog, CopyField, Spinner } from "../ui/index.tsx";
import { embedSnippet, keyLink, viewerUrl } from "./share.ts";

export const mapKeysUrl = (mapId: string) =>
  `/api/api-keys?kind=map&mapId=${encodeURIComponent(mapId)}`;

export function ShareDialog({
  open,
  onOpenChange,
  map,
  draftSlug,
  onMapChange,
  isAdmin = true,
  origin = window.location.origin,
}: {
  /** Admins share every way; a non-admin owner only with roles (D-133). */
  isAdmin?: boolean;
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
                {isAdmin
                  ? "Share it with roles, make it public, or give out keys for it. Viewers see the saved map."
                  : "Share it with roles that can read every layer on it. Viewers see the saved map."}
              </Dialog.Description>
            </div>
            <Dialog.Close render={<Button variant="ghost" aria-label="Close" />}>
              <LuX className="size-4" aria-hidden />
            </Dialog.Close>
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
            <RolesSection map={map} isAdmin={isAdmin} open={open} onMapChange={onMapChange} />
            {isAdmin && <VisibilitySection map={map} onMapChange={onMapChange} />}
            <LinkSection map={map} origin={origin} />
            {isAdmin && (
              <>
                <KeysSection map={map} origin={origin} created={created} onCreated={setCreated} />
                <EmbedSection map={map} origin={origin} created={created} />
              </>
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

const titles = (layers: readonly { title: string }[]) =>
  layers.map((l) => `“${l.title}”`).join(", ");

/**
 * Roles (D-133): a switch per non-admin role. An admin sharing with a role that
 * can't read some layers confirms first, since the role then reads them whole
 * through the map; a non-admin owner can share only with roles that read them all.
 */
function RolesSection({
  map,
  isAdmin,
  open,
  onMapChange,
}: {
  map: KartaMap;
  isAdmin: boolean;
  open: boolean;
  onMapChange: (map: KartaMap) => void;
}) {
  const { mutate } = useSWRConfig();
  const key = open ? `/api/maps/${encodeURIComponent(map.id)}/roles` : null;
  const {
    data,
    error: loadError,
    mutate: reload,
  } = useSWR<{ roles: MapRoleChoice[] }, ApiError>(key);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<MapRoleChoice | null>(null);

  async function change(role: MapRoleChoice, share: boolean, grantLayers = false) {
    setBusy(role.id);
    setError(null);
    try {
      const path = `/api/maps/${encodeURIComponent(map.id)}/roles/${encodeURIComponent(role.id)}`;
      const result = await api<{ map: KartaMap }>(
        path,
        share
          ? { method: "PUT", body: grantLayers ? { grantLayers: true } : {} }
          : { method: "DELETE" },
      );
      onMapChange(result.map);
      void mutate("/api/maps");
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
    <Section title="Roles">
      <p className="text-xs text-neutral-600">
        Members of a role see the map in their list and open it with their own account. They read
        each layer as their role allows, row rules included.
      </p>
      {loadError && <Alert>{loadError.message}</Alert>}
      {!data && !loadError && (
        <p className="flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Loading roles…
        </p>
      )}
      {data && data.roles.length === 0 && (
        <p className="text-sm text-neutral-600">There are no roles besides Admin yet.</p>
      )}
      {data && data.roles.length > 0 && (
        <ul
          aria-label="Roles"
          className="divide-y divide-neutral-200 rounded-md border border-neutral-200"
        >
          {data.roles.map((role) => {
            const shared = role.shared !== null;
            const blocked = !shared && !isAdmin && role.unreadable.length > 0;
            const id = `map-role-${role.id}`;
            return (
              <li key={role.id} className="flex items-start gap-3 p-3">
                <input
                  id={id}
                  type="checkbox"
                  checked={shared}
                  disabled={busy !== null || blocked}
                  onChange={() => {
                    if (shared) void change(role, false);
                    else if (isAdmin && role.unreadable.length > 0) setConfirm(role);
                    else void change(role, true);
                  }}
                  aria-describedby={`${id}-help`}
                  className="mt-0.5 accent-primary-600"
                />
                <div className="min-w-0 text-sm">
                  <label htmlFor={id} className="font-medium text-neutral-900">
                    {role.name}
                  </label>
                  <p id={`${id}-help`} className="text-xs text-neutral-600">
                    {shared && role.shared?.grants && role.unreadable.length > 0
                      ? `Reads ${titles(role.unreadable)} through this map, which its role can't on its own.`
                      : shared
                        ? "Shared. Reads the layers as its role allows."
                        : blocked
                          ? `Can't read ${titles(role.unreadable)}. Only an admin can share the map with this role.`
                          : role.unreadable.length > 0
                            ? `Can't read ${titles(role.unreadable)} on its own.`
                            : "Reads every layer on this map."}
                  </p>
                </div>
                {busy === role.id && <Spinner className="size-3.5 text-neutral-500" />}
              </li>
            );
          })}
        </ul>
      )}
      {error && <Alert>{error}</Alert>}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(next) => !next && busy === null && setConfirm(null)}
        title={`Share with ${confirm?.name ?? "this role"}?`}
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
            <li key={layer.id}>{layer.title}</li>
          ))}
        </ul>
        <p className="mt-2">
          Only admins can change the map while it is shared this way. Layers the role already reads
          keep its row rules.
        </p>
      </ConfirmDialog>
    </Section>
  );
}

function VisibilitySection({
  map,
  onMapChange,
}: {
  map: KartaMap;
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
      void mutate("/api/maps");
      setConfirmPublic(false);
    } catch (caught) {
      setError(toMessage(caught));
      setConfirmPublic(false);
    } finally {
      setBusy(false);
    }
  }

  const options: { value: MapVisibility; label: string; help: string }[] = [
    {
      value: "private",
      label: "Private",
      help: "Only people with a key for this map can open it.",
    },
    {
      value: "public",
      label: "Public",
      help: "Anyone with the link can open it, without signing in.",
    },
  ];

  return (
    <Section title="Visibility">
      <fieldset disabled={busy} aria-busy={busy || undefined}>
        <legend className="sr-only">Visibility</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {options.map((option) => (
            <label
              key={option.value}
              className={cx(
                "flex cursor-pointer items-start gap-3 rounded-md border p-3",
                map.visibility === option.value
                  ? "border-primary-600 bg-primary-50/50"
                  : "border-neutral-200",
                busy && "cursor-not-allowed",
              )}
            >
              <input
                type="radio"
                name={`map-visibility-${map.id}`}
                value={option.value}
                checked={map.visibility === option.value}
                onChange={() => {
                  if (option.value === "public") setConfirmPublic(true);
                  else void change("private");
                }}
                className="mt-0.5 accent-primary-600"
              />
              <span>
                <span className="block text-sm font-medium text-neutral-900">{option.label}</span>
                <span className="block text-xs text-neutral-600">{option.help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {busy && !confirmPublic && (
        <p className="flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Saving…
        </p>
      )}
      {error && <Alert>{error}</Alert>}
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
                  {item.layer.title}
                  {confirmPublic && <LayerRowRules layerId={item.layerId} />}
                </li>
              ))}
            </ul>
            <p className="mt-2">
              They stay private everywhere else. Row rules do not apply through a public map: it
              reads its layers whole.
            </p>
          </>
        ) : (
          <p className="mt-2">All its layers are public already.</p>
        )}
        <p className="mt-2">Layers added to the map later become readable through it too.</p>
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
          {permission.roleName} reads only rows where {permission.rowFilterText}
        </li>
      ))}
    </ul>
  );
}

function LinkSection({ map, origin }: { map: KartaMap; origin: string }) {
  const url = viewerUrl(origin, map.slug);
  return (
    <Section title="Link">
      <CopyField
        label="Viewer link"
        value={url}
        description={
          map.visibility === "public"
            ? "Anyone with this link can open the map."
            : "While the map is private, this link works only with a key, or for signed-in members of the roles above."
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
  const [errors, setErrors] = useState<{ name?: string; date?: string }>({});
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
      void globalMutate("/api/maps");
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
        <div className="overflow-x-auto">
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
          void globalMutate("/api/maps");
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
