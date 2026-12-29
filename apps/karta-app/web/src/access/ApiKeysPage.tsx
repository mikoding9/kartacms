/**
 * Access › API keys (D-072): every key, map keys and personal keys, newest
 * first, with filters (active keys by default). Everyone makes personal keys
 * for themselves, for QGIS and scripts; a key reads what its user reads (D-085),
 * and one that writes also changes what they can, until it expires (D-172).
 * Admins see and revoke every key; others only their own personal keys. The
 * secret is shown once, when a key is made; lists show only its prefix.
 */
import { Dialog } from "@base-ui/react/dialog";
import { type FormEvent, useState } from "react";
import { LuPlus } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { formatDateTime } from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type {
  ApiKey,
  ApiKeyAccess,
  ApiKeyKind,
  ApiKeyStatus,
  CreatedApiKey,
} from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { Card, formatDate } from "../layers/shared.tsx";
import { relativeTime } from "../notifications/format.ts";
import {
  Alert,
  Badge,
  Button,
  CopyField,
  DataTable,
  EmptyState,
  Fieldset,
  PageHeader,
  Radio,
  RadioGroup,
  Select,
  type TableColumn,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import {
  EMPTY_KEY_FORM,
  expiryText,
  type KeyFormErrors,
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

/** A personal key acts as someone, so it ends unless they choose otherwise. */
const NEW_PERSONAL_KEY: KeyFormState = { ...EMPTY_KEY_FORM, expiry: "90d" };

/** The refusals about the expiry of a key that writes, said on its field. */
const EXPIRY_REFUSALS = new Set(["expiry_required", "expiry_too_late"]);

/** GET /api/api-keys with the filters that are set. */
export function keysUrl(kind: KindFilter, status: StatusFilter): string {
  const params = new URLSearchParams();
  if (kind) params.set("kind", kind);
  if (status) params.set("status", status);
  const query = params.toString();
  return query ? `/api/api-keys?${query}` : "/api/api-keys";
}

const ACCESS_LABEL: Record<ApiKeyAccess, string> = { read: "Read", write: "Read and write" };

const DAY_MS = 86_400_000;
/** A key that writes is marked this long before it expires. */
const SOON_DAYS = 14;
/** An expired key that wrote is pointed out for this long, unless revoked. */
const RECENT_DAYS = 30;

/** Whole days from now until the key expires, negative once it has; null for never. */
const daysLeft = (key: Pick<ApiKey, "expiresAt">, now = Date.now()) =>
  key.expiresAt === null ? null : Math.ceil((Date.parse(key.expiresAt) - now) / DAY_MS);

/** "Expires in 3 days" for an active key that writes and ends soon; else null. */
export function expiresSoon(
  key: Pick<ApiKey, "access" | "status" | "expiresAt">,
  now = Date.now(),
): string | null {
  const days = daysLeft(key, now);
  if (key.access !== "write" || key.status !== "active" || days === null || days > SOON_DAYS) {
    return null;
  }
  return days <= 1 ? "Expires within a day" : `Expires in ${days} days`;
}

const KIND_LABEL: Record<ApiKeyKind, string> = { map: "Map", personal: "Personal" };

export function ApiKeysPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const [kind, setKind] = useState<KindFilter>("");
  const [status, setStatus] = useState<StatusFilter>("active");
  const url = keysUrl(canAdminister ? kind : "personal", status);
  const { data, error, mutate } = useSWR<{ keys: ApiKey[] }, ApiError>(url);
  // The list shows active keys at first, so a script whose key ran out needs its own notice.
  const { data: expiredData, mutate: mutateExpired } = useSWR<{ keys: ApiKey[] }, ApiError>(
    keysUrl("personal", "expired"),
  );
  const expired = (expiredData?.keys ?? []).filter(
    (key) => key.access === "write" && (daysLeft(key) ?? 0) > -RECENT_DAYS,
  );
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
      cell: ({ row: { original: key } }) => (
        <>
          {key.name}
          <span className="block font-mono text-xs font-normal text-neutral-600">
            {keyHint(key)}
          </span>
        </>
      ),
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
      id: "access",
      header: "Access",
      accessorFn: (key) => key.access,
      enableSorting: true,
      meta: { className: "whitespace-nowrap" },
      cell: ({ row }) => (
        <Badge tone={row.original.access === "write" ? "blue" : "gray"}>
          {ACCESS_LABEL[row.original.access]}
        </Badge>
      ),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (key) => key.status,
      enableSorting: true,
      cell: ({ row }) => <KeyStatusBadge status={row.original.status} />,
    },
    {
      id: "used",
      header: "Last used",
      accessorFn: (key) => key.lastUsedAt ?? "",
      enableSorting: true,
      sortDescFirst: true,
      meta: { className: "whitespace-nowrap text-neutral-700" },
      cell: ({ row: { original: key } }) =>
        key.lastUsedAt ? (
          <Tooltip label={formatDateTime(key.lastUsedAt)}>
            <time dateTime={key.lastUsedAt} className="cursor-default">
              {relativeTime(key.lastUsedAt)}
            </time>
          </Tooltip>
        ) : (
          <span className="text-neutral-500">Never</span>
        ),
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
      cell: ({ row }) => {
        const soon = expiresSoon(row.original);
        return (
          <>
            {expiryText(row.original)}
            {soon && <span className="block text-xs font-medium text-amber-800">{soon}</span>}
          </>
        );
      },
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
        searchPlaceholder="Search name or key"
        searchText={(key) => `${key.name} ${keyHint(key)}`}
        skeletonColumns={3}
        toolbar={
          <>
            {canAdminister && (
              <Select
                aria-label="Kind"
                className="!w-auto min-w-36"
                value={kind}
                options={[
                  { value: "", label: "Kind: all" },
                  { value: "map", label: "Map keys" },
                  { value: "personal", label: "Personal keys" },
                ]}
                onValueChange={(value) => setKind(value as KindFilter)}
              />
            )}
            <Select
              aria-label="Status"
              className="!w-auto min-w-36"
              value={status}
              options={[
                { value: "", label: "Status: all" },
                { value: "active", label: "Active" },
                { value: "expired", label: "Expired" },
                { value: "revoked", label: "Revoked" },
              ]}
              onValueChange={(value) => setStatus(value as StatusFilter)}
            />
          </>
        }
        empty={
          <EmptyState title="No keys match">
            {canAdminister
              ? "Map keys are made in a map's Share dialog. Personal keys are made here."
              : "Make a personal key to use your layers from QGIS or a script."}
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
            ? "Keys let other clients work without signing in. Map keys read one map and come from its Share dialog; personal keys act as their user, for QGIS and scripts."
            : "Personal keys let QGIS and scripts work as you, without signing in."
        }
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <LuPlus className="size-4" aria-hidden />
            New personal key
          </Button>
        }
      />
      {expired.length > 0 && status !== "expired" && (
        <div className="mb-4">
          <Alert tone="warning">
            {expired.length === 1
              ? "A key that writes has"
              : `${expired.length} keys that write have`}{" "}
            expired: {expired.map((key) => `“${key.name}”`).join(", ")}. Scripts that use{" "}
            {expired.length === 1 ? "it" : "them"} no longer work.{" "}
            <button
              type="button"
              className="font-medium underline"
              onClick={() => setStatus("expired")}
            >
              Show expired keys
            </button>
          </Alert>
        </div>
      )}
      {content}
      <AgentText />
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
          await Promise.all([mutate(), mutateExpired()]);
        }}
      />
    </div>
  );
}

/** What to tell an AI agent (D-244): where to begin. The key is not in it, so it goes separately. */
function AgentText({ origin = window.location.origin }: { origin?: string }) {
  return (
    <Card
      className="mt-6"
      title="Give this to your agent"
      description="An AI agent, such as Claude Code or Codex, can make a map for you. Make a personal key that reads and writes, and paste it when the agent asks. What the agent makes is private until a person shares it."
    >
      <CopyField
        label="Text for your agent"
        multiline
        value={`Make a map with ${APP_NAME}. Start at ${origin}/llms.txt and follow the guide it links to. Ask me for the API key and for what the map should show.`}
      />
    </Card>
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
      {apiKey.user.name || apiKey.user.email}
      {apiKey.status === "active" && (
        <span className="block text-xs text-neutral-500">
          {apiKey.access === "write" ? "Acts as the owner" : "Reads what the owner reads"}, while
          the owner is active.
        </span>
      )}
    </span>
  );
}

/** New personal key: name, access and expiry, then the key once with how to use it. */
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
  const [form, setForm] = useState<KeyFormState>(NEW_PERSONAL_KEY);
  const [access, setAccess] = useState<ApiKeyAccess>("read");
  const user = useCurrentUser();
  const writes = access === "write";
  const [errors, setErrors] = useState<KeyFormErrors>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);

  const close = () => {
    if (busy) return;
    setForm(NEW_PERSONAL_KEY);
    setAccess("read");
    setErrors({});
    setError(null);
    setCreated(null);
    onOpenChange(false);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const checked = keyFormBody(form, new Date(), writes);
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
        body: { ...checked.body, access },
      });
      setCreated(result);
      onCreated();
    } catch (caught) {
      if (caught instanceof ApiError && EXPIRY_REFUSALS.has(caught.code)) {
        setErrors({ expiry: caught.message });
      } else setError(toMessage(caught));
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
            For QGIS and scripts, which then work as you. No key can manage people, teams,
            permissions, sharing or what is public.
          </Dialog.Description>
          {created ? (
            <div className="mt-4">
              <SecretOnce secret={created.secret}>
                <div className="space-y-3 rounded-md bg-neutral-50 p-3">
                  <CopyField
                    label="Try it in a terminal"
                    value={`curl -H "Authorization: Bearer ${created.secret}" ${origin}/api/layers`}
                  />
                  <p className="text-sm text-neutral-700">
                    {/* In a new tab: leaving this page loses the key. */}
                    <a href="/docs/api" target="_blank" rel="noopener" className="link-inline">
                      Read what a key can do in the API reference
                    </a>{" "}
                    (opens in a new tab).
                  </p>
                </div>
                <div className="space-y-3 rounded-md bg-neutral-50 p-3">
                  <p className="text-sm text-neutral-700">
                    In QGIS, add an OGC API connection to this address and set the HTTP header{" "}
                    <code className="font-mono">Authorization</code> to{" "}
                    <code className="font-mono">Bearer</code> followed by the key. A client that
                    cannot set headers can add <code className="font-mono">?api_key=</code> and the
                    key to its <code className="font-mono">/ogc</code> URLs instead.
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
              <Fieldset legend="Access">
                <RadioGroup
                  aria-label="Access"
                  value={access}
                  onValueChange={(next: ApiKeyAccess) => {
                    setAccess(next);
                    setErrors({});
                    if (next === "write" && form.expiry === "never") {
                      setForm({ ...form, expiry: "90d" });
                    }
                  }}
                  className="grid gap-2 sm:grid-cols-2"
                >
                  <Radio
                    variant="card"
                    value="read"
                    label={ACCESS_LABEL.read}
                    description="Reads what you can read."
                  />
                  <Radio
                    variant="card"
                    value="write"
                    label={ACCESS_LABEL.write}
                    description="Also changes layers, maps, features and uploads, as you can."
                  />
                </RadioGroup>
              </Fieldset>
              {writes && !can(user, "edit_features") && (
                <Alert tone="info">
                  With your role, this key could change only your own maps and exports.
                </Alert>
              )}
              <KeyFormFields
                writes={writes}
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
