/**
 * Access › API keys (D-072): every key, map keys and personal keys, newest
 * first, with filters (active keys by default). Everyone makes personal keys
 * for themselves, for QGIS and scripts; a key reads what its user reads (D-085).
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
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { formatDate, SelectField } from "../layers/shared.tsx";
import {
  Alert,
  Button,
  CopyField,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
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
  const canAdminister = can(useCurrentUser(), "administer");
  const [kind, setKind] = useState<KindFilter>("");
  const [status, setStatus] = useState<StatusFilter>("active");
  const url = keysUrl(canAdminister ? kind : "personal", status);
  const { data, error, mutate } = useSWR<{ keys: ApiKey[] }, ApiError>(url);
  const [creating, setCreating] = useState(false);
  const [toRevoke, setToRevoke] = useState<ApiKey | null>(null);

  const table = useTableView({ sort: "-created" });
  const columns: TableColumn<ApiKey>[] = [
    {
      id: "name",
      header: "Name",
      accessorFn: (key) => key.name.toLowerCase(),
      enableSorting: true,
      enableHiding: false,
      meta: { className: "font-medium text-neutral-900" },
      cell: ({ row }) => row.original.name,
    },
    ...(canAdminister
      ? ([
          {
            id: "kind",
            header: "Kind",
            accessorFn: (key) => key.kind,
            enableSorting: true,
            meta: { className: "text-neutral-700" },
            cell: ({ row }) => KIND_LABEL[row.original.kind],
          },
          {
            id: "scope",
            header: "Map or owner",
            meta: { className: "text-neutral-700" },
            cell: ({ row }) => <KeyScope apiKey={row.original} />,
          },
        ] satisfies TableColumn<ApiKey>[])
      : []),
    {
      id: "key",
      header: "Key",
      meta: { className: "font-mono text-xs text-neutral-700" },
      cell: ({ row }) => keyHint(row.original),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (key) => key.status,
      enableSorting: true,
      cell: ({ row }) => <KeyStatusBadge status={row.original.status} />,
    },
    {
      id: "created",
      header: "Created",
      accessorFn: (key) => key.createdAt,
      enableSorting: true,
      sortDescFirst: true,
      meta: { className: "whitespace-nowrap text-neutral-700" },
      cell: ({ row }) => formatDate(row.original.createdAt),
    },
    {
      id: "expires",
      header: "Expires",
      accessorFn: (key) => key.expiresAt ?? "9999",
      enableSorting: true,
      meta: { className: "whitespace-nowrap text-neutral-700" },
      cell: ({ row }) => expiryText(row.original),
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableHiding: false,
      meta: { className: "text-right" },
      cell: ({ row: { original: key } }) =>
        key.status !== "revoked" && (
          <Button
            variant="ghost"
            aria-label={`Revoke ${key.name}`}
            onClick={() => {
              setToRevoke(key);
            }}
          >
            Revoke
          </Button>
        ),
    },
  ];

  const content =
    error && !data ? (
      <Alert title="The keys could not be loaded">{error.message}</Alert>
    ) : (
      <DataTable
        id="api-keys"
        label="API keys"
        mode="client"
        table={table}
        columns={columns}
        rows={data?.keys}
        getRowId={(key) => key.id}
        rowLabel={(key) => key.name}
        searchPlaceholder="Search key names"
        searchText={(key) => key.name}
        skeletonColumns={3}
        toolbar={
          <>
            {canAdminister && (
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
          </>
        }
        empty={
          <EmptyState title="No keys match">
            {canAdminister
              ? "Map keys are made in a map's Share dialog. Personal keys are made here."
              : "Make a personal key to read your layers from QGIS or a script."}
          </EmptyState>
        }
      />
    );

  return (
    <div>
      <PageHeader
        title="API keys"
        description={
          canAdminister
            ? "Keys let other clients read maps and layers without signing in. Map keys come from a map's Share dialog; personal keys read what their user reads, for QGIS and scripts."
            : "Personal keys let QGIS and scripts read what you read, without signing in."
        }
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <LuPlus className="size-4" aria-hidden />
            New personal key
          </Button>
        }
      />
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
          toast.success(`“${revoked.name}” was revoked. ${REVOKE_NOTE}`);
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
          Reads what the owner reads, while the owner is active.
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
            A personal key reads what you read, for QGIS and scripts. It is read-only.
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
