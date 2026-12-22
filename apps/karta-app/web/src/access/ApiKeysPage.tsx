/**
 * Access › API keys (D-072): every key, map keys and personal keys, newest
 * first, with filters (active keys by default). Everyone makes personal keys
 * for themselves, for QGIS and scripts; a key reads as its user's role (D-085).
 * Admins see and revoke every key; others only their own personal keys. The
 * secret is shown once, when a key is made; lists show only its prefix.
 */
import { Dialog } from "@base-ui/react/dialog";
import { type FormEvent, useState } from "react";
import { LuPlus } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { type ApiError, api } from "../api/client.ts";
import type { ApiKey, ApiKeyKind, ApiKeyStatus, CreatedApiKey } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Card, formatDate, SelectField } from "../layers/shared.tsx";
import { Alert, Button, CopyField, EmptyState, PageHeader, Spinner } from "../ui/index.tsx";
import {
  EMPTY_KEY_FORM,
  expiryText,
  KeyFormFields,
  type KeyFormState,
  KeyStatusBadge,
  keyFormBody,
  keyHint,
  REVOKE_NOTE,
  RevokeKeyDialog,
  SecretOnce,
  toMessage,
} from "./keys.tsx";

type KindFilter = ApiKeyKind | "";
type StatusFilter = ApiKeyStatus | "";

/** GET /api/api-keys with the filters that are set. */
export function keysUrl(kind: KindFilter, status: StatusFilter): string {
  const params = new URLSearchParams();
  if (kind) params.set("kind", kind);
  if (status) params.set("status", status);
  const query = params.toString();
  return query ? `/api/api-keys?${query}` : "/api/api-keys";
}

const KIND_LABEL: Record<ApiKeyKind, string> = { map: "Map", personal: "Personal" };

export function ApiKeysPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const [kind, setKind] = useState<KindFilter>("");
  const [status, setStatus] = useState<StatusFilter>("active");
  const url = keysUrl(isAdmin ? kind : "personal", status);
  const { data, error, isLoading, mutate } = useSWR<{ keys: ApiKey[] }, ApiError>(url);
  const [creating, setCreating] = useState(false);
  const [toRevoke, setToRevoke] = useState<ApiKey | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  let content: React.ReactNode;
  if (isLoading) {
    content = (
      <div className="flex justify-center py-12">
        <Spinner label="Loading keys" />
      </div>
    );
  } else if (error || !data) {
    content = (
      <Alert title="The keys could not be loaded">{error?.message ?? "No data received."}</Alert>
    );
  } else if (data.keys.length === 0) {
    content = (
      <EmptyState title="No keys match">
        {isAdmin
          ? "Map keys are made in a map's Share dialog. Personal keys are made here."
          : "Make a personal key to read your layers from QGIS or a script."}
      </EmptyState>
    );
  } else {
    content = (
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">API keys</caption>
            <thead className="text-xs text-neutral-500 uppercase">
              <tr>
                {(isAdmin
                  ? ["Name", "Kind", "Map or owner", "Key", "Status", "Created", "Expires"]
                  : ["Name", "Key", "Status", "Created", "Expires"]
                ).map((heading) => (
                  <th key={heading} scope="col" className="py-2 pr-3 font-medium">
                    {heading}
                  </th>
                ))}
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data.keys.map((key) => (
                <tr key={key.id} aria-label={key.name} className="align-middle">
                  <td className="py-2 pr-3 font-medium text-neutral-900">{key.name}</td>
                  {isAdmin && (
                    <>
                      <td className="py-2 pr-3 text-neutral-700">{KIND_LABEL[key.kind]}</td>
                      <td className="py-2 pr-3 text-neutral-700">
                        <KeyScope apiKey={key} />
                      </td>
                    </>
                  )}
                  <td className="py-2 pr-3 font-mono text-xs text-neutral-700">{keyHint(key)}</td>
                  <td className="py-2 pr-3">
                    <KeyStatusBadge status={key.status} />
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap text-neutral-700">
                    {formatDate(key.createdAt)}
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap text-neutral-700">
                    {expiryText(key)}
                  </td>
                  <td className="py-2 text-right">
                    {key.status !== "revoked" && (
                      <Button
                        variant="ghost"
                        aria-label={`Revoke ${key.name}`}
                        onClick={() => {
                          setNotice(null);
                          setToRevoke(key);
                        }}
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
      </Card>
    );
  }

  return (
    <div>
      <PageHeader
        title="API keys"
        description={
          isAdmin
            ? "Keys let other clients read maps and layers without signing in. Map keys come from a map's Share dialog; personal keys read what their user's role reads, for QGIS and scripts."
            : "Personal keys let QGIS and scripts read what your role reads, without signing in."
        }
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <LuPlus className="size-4" aria-hidden />
            New personal key
          </Button>
        }
      />
      {notice && (
        <div className="mb-4">
          <Alert tone="success">{notice}</Alert>
        </div>
      )}
      <div className="mb-4 flex flex-wrap gap-4">
        {isAdmin && (
          <SelectField
            label="Kind"
            className="w-44"
            value={kind}
            options={[
              { value: "", label: "All kinds" },
              { value: "map", label: "Map keys" },
              { value: "personal", label: "Personal keys" },
            ]}
            onChange={(event) => setKind(event.target.value as KindFilter)}
          />
        )}
        <SelectField
          label="Status"
          className="w-44"
          value={status}
          options={[
            { value: "active", label: "Active" },
            { value: "expired", label: "Expired" },
            { value: "revoked", label: "Revoked" },
            { value: "", label: "All statuses" },
          ]}
          onChange={(event) => setStatus(event.target.value as StatusFilter)}
        />
      </div>
      {content}
      <NewPersonalKeyDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={() => void mutate()}
      />
      <RevokeKeyDialog
        apiKey={toRevoke}
        onClose={() => setToRevoke(null)}
        onRevoked={async (revoked) => {
          setToRevoke(null);
          setNotice(`“${revoked.name}” was revoked. ${REVOKE_NOTE}`);
          await mutate();
        }}
      />
    </div>
  );
}

function KeyScope({ apiKey }: { apiKey: ApiKey }) {
  if (apiKey.kind === "map") {
    return apiKey.map ? (
      <Link href={`/maps/${apiKey.map.id}`} className="text-link hover:underline">
        {apiKey.map.title}
      </Link>
    ) : (
      <span className="text-neutral-500">—</span>
    );
  }
  if (!apiKey.user) {
    return (
      <span>
        Deleted user
        {apiKey.status === "active" && (
          <span className="block text-xs text-amber-800">The owner is gone: it reads nothing.</span>
        )}
      </span>
    );
  }
  return (
    <span title={apiKey.user.email}>
      {apiKey.userName || apiKey.user.name || apiKey.user.email}
      {apiKey.status === "active" && (
        <span className="block text-xs text-neutral-500">
          Reads what the owner's role reads, while the owner is active.
        </span>
      )}
    </span>
  );
}

/** New personal key: name and expiry, then the key once with how to use it in QGIS. */
function NewPersonalKeyDialog({
  open,
  onOpenChange,
  onCreated,
  origin = window.location.origin,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
  origin?: string;
}) {
  const [form, setForm] = useState<KeyFormState>(EMPTY_KEY_FORM);
  const [errors, setErrors] = useState<{ name?: string; date?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);

  const close = () => {
    if (busy) return;
    setForm(EMPTY_KEY_FORM);
    setErrors({});
    setError(null);
    setCreated(null);
    onOpenChange(false);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const checked = keyFormBody(form);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    setError(null);
    try {
      const result = await api<CreatedApiKey>("/api/api-keys", {
        method: "POST",
        body: checked.body,
      });
      setCreated(result);
      onCreated();
    } catch (caught) {
      setError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && close()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 max-h-[calc(100vh-2rem)] w-[min(34rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            New personal key
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            A personal key reads what your role reads, for QGIS and scripts. It is read-only.
          </Dialog.Description>
          {created ? (
            <div className="mt-4">
              <SecretOnce secret={created.secret}>
                <div className="space-y-3 rounded-md bg-neutral-50 p-3">
                  <p className="text-sm text-neutral-700">
                    In QGIS, add an OGC API connection to this address and set the HTTP header{" "}
                    <code className="font-mono">Authorization</code> to{" "}
                    <code className="font-mono">Bearer</code> followed by the key. A client that
                    cannot set headers can add <code className="font-mono">?api_key=</code> and the
                    key to its URLs instead.
                  </p>
                  <CopyField label="OGC API address" value={`${origin}/ogc`} />
                  <CopyField
                    label="Authorization header value"
                    value={`Bearer ${created.secret}`}
                  />
                </div>
                <div className="flex justify-end">
                  <Button variant="primary" onClick={close}>
                    Done
                  </Button>
                </div>
              </SecretOnce>
            </div>
          ) : (
            <form className="mt-4 space-y-4" noValidate onSubmit={submit}>
              <KeyFormFields
                form={form}
                onChange={setForm}
                errors={errors}
                nameDescription="What it is for, e.g. “QGIS on my laptop”."
              />
              {error && <Alert>{error}</Alert>}
              <div className="flex justify-end gap-2">
                <Button onClick={close} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" busy={busy}>
                  Create key
                </Button>
              </div>
            </form>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
