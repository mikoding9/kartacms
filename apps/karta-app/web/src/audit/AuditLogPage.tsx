/**
 * The audit log (/access/audit, admins, D-145): every change made through the
 * admin API, newest first, searched, filtered, sorted and paged on the server
 * (D-143). Each row says who did what to which item; the route and the request
 * details are there for when the summary is not enough.
 */
import { Popover } from "@base-ui/react/popover";
import useSWR from "swr";
import { Link } from "wouter";
import { keyHint } from "../access/keys.tsx";
import { ROLES } from "../access/roles.tsx";
import { formatDateTime } from "../activity/shared.tsx";
import type { ApiError } from "../api/client.ts";
import { relativeTime } from "../notifications/format.ts";
import {
  Alert,
  Badge,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  type TableFilter,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";

/** One row of GET /api/audit. */
export interface AuditEvent {
  id: string;
  at: string;
  /** Null for the system; `id` null once the user is deleted, `label` kept. */
  actor: { id: string | null; label: string | null } | null;
  /** The API key it was made with, as it was then: kept when the key is gone (D-173). */
  key: { name: string; prefix: string } | null;
  action: string;
  entityType: string;
  entityId: string | null;
  title: string | null;
  method: string;
  route: string;
  status: number;
  details: unknown;
}

type Tone = "gray" | "blue" | "green" | "amber" | "red";

const ACTIONS: Record<string, { label: string; tone: Tone }> = {
  create: { label: "Created", tone: "green" },
  update: { label: "Updated", tone: "blue" },
  delete: { label: "Deleted", tone: "red" },
  delete_with_data: { label: "Started deleting with data", tone: "red" },
  rename: { label: "Renamed", tone: "blue" },
  add_member: { label: "Added a member", tone: "green" },
  remove_member: { label: "Removed a member", tone: "red" },
  set_visibility: { label: "Changed the visibility", tone: "amber" },
  complete: { label: "Finished the upload", tone: "green" },
  abort: { label: "Aborted", tone: "gray" },
  cancel: { label: "Cancelled", tone: "gray" },
  retry: { label: "Retried", tone: "blue" },
  duplicate: { label: "Duplicated", tone: "green" },
  publish: { label: "Published", tone: "green" },
  refresh: { label: "Refreshed", tone: "blue" },
  set_schedule: { label: "Set the schedule", tone: "blue" },
  remove_schedule: { label: "Removed the schedule", tone: "red" },
  run_schedule: { label: "Started a reload", tone: "blue" },
  scheduled_refresh: { label: "Refreshed on schedule", tone: "blue" },
  schedule_stopped: { label: "Stopped the schedule", tone: "red" },
  reprocess: { label: "Processed again", tone: "blue" },
  purge_cache: { label: "Emptied the cache", tone: "blue" },
  set_default: { label: "Made the default", tone: "blue" },
  set_thumbnail: { label: "Set the thumbnail", tone: "blue" },
  rotate_secret: { label: "Made a new secret", tone: "amber" },
  test: { label: "Sent a test", tone: "gray" },
  resend: { label: "Sent again", tone: "blue" },
  stop: { label: "Turned off after failing", tone: "red" },
  allow_editing: { label: "Allowed editing", tone: "amber" },
  lock_editing: { label: "Locked editing", tone: "blue" },
  restore: { label: "Restored", tone: "green" },
  revoke: { label: "Revoked", tone: "red" },
  link: { label: "Made an invite or reset link", tone: "amber" },
  sign_in: { label: "Signed in", tone: "gray" },
};

const ENTITY_TYPES: Record<string, string> = {
  layer: "Layer",
  map: "Map",
  field: "Field",
  style: "Style",
  user: "User",
  team: "Team",
  // Up to 0.3.0, before teams (D-165); the entries stay.
  role: "Role",
  api_key: "API key",
  upload: "Upload",
  export: "Export",
  job: "Job",
  basemap: "Basemap",
  font: "Font",
  sprite_set: "Icon set",
  settings: "Settings",
  permission: "Permission",
  webhook: "Webhook",
  webhook_delivery: "Webhook message",
  feature: "Feature",
};

export const actionLabel = (action: string) => ACTIONS[action]?.label ?? action.replace(/_/g, " ");
export const entityTypeLabel = (type: string) => ENTITY_TYPES[type] ?? type.replace(/_/g, " ");

/** The page an item has, when it has one; never for a deletion, whose item is gone. */
export function entityHref(
  event: Pick<AuditEvent, "entityType" | "entityId" | "action">,
): string | null {
  if (event.action === "delete") return null;
  const id = event.entityId ? encodeURIComponent(event.entityId) : null;
  switch (event.entityType) {
    case "layer":
      return id && `/layers/${id}`;
    case "map":
      return id && `/maps/${id}`;
    case "team":
      return id && `/access/teams/${id}`;
    case "job":
      return id && `/jobs/${id}`;
    case "upload":
      return id && `/files/uploads/${id}`;
    case "user":
      return "/access/users";
    case "api_key":
      return "/access/api-keys";
    case "basemap":
      return "/assets/basemaps";
    case "font":
      return "/assets/fonts";
    case "sprite_set":
      return "/assets/icons";
    case "settings":
      return "/settings/catalogue";
    case "webhook":
      return id && `/settings/webhooks/${id}`;
    case "webhook_delivery":
      return "/settings/webhooks";
    case "export":
      return "/files/exports";
    default:
      return null;
  }
}

const COLUMNS: TableColumn<AuditEvent>[] = [
  {
    id: "at",
    header: "When",
    accessorFn: (event) => event.at,
    enableSorting: true,
    enableHiding: false,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => (
      <Tooltip label={formatDateTime(row.original.at)}>
        <time dateTime={row.original.at} className="cursor-default">
          {relativeTime(row.original.at)}
        </time>
      </Tooltip>
    ),
  },
  {
    id: "actor",
    header: "Who",
    cell: ({ row }) => {
      const actor = row.original.actor;
      if (!actor) return <span className="text-neutral-500">System</span>;
      const { key } = row.original;
      return (
        <span>
          {actor.label ?? "Deleted user"}
          {key && (
            <span className="block text-xs text-neutral-600">
              with key “{key.name}” <span className="font-mono">{keyHint(key)}</span>
            </span>
          )}
        </span>
      );
    },
  },
  {
    id: "action",
    header: "Action",
    cell: ({ row }) => {
      const known = ACTIONS[row.original.action];
      return <Badge tone={known?.tone ?? "gray"}>{actionLabel(row.original.action)}</Badge>;
    },
  },
  {
    id: "what",
    header: "What",
    enableHiding: false,
    cell: ({ row }) => <What event={row.original} />,
  },
  {
    id: "route",
    header: "Route",
    meta: { className: "font-mono text-xs text-neutral-600" },
    cell: ({ row }) => `${row.original.method} ${row.original.route}`,
  },
  {
    id: "status",
    header: "Status",
    meta: { className: "tabular-nums text-neutral-600" },
    cell: ({ row }) => row.original.status,
  },
  {
    id: "details",
    header: "Details",
    cell: ({ row }) =>
      row.original.details == null ? null : <DetailsButton event={row.original} />,
  },
];

function What({ event }: { event: AuditEvent }) {
  const name = event.title ?? event.entityId;
  const href = entityHref(event);
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 text-xs text-neutral-500">{entityTypeLabel(event.entityType)}</span>
      {name &&
        (href ? (
          <Link href={href} className="truncate font-medium text-link hover:underline">
            {name}
          </Link>
        ) : (
          <span className="truncate font-medium">{name}</span>
        ))}
    </span>
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The names in a list of teams or people; empty for anything else. */
const namesIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) && typeof item.name === "string" && item.name
          ? [item.name]
          : isRecord(item) && typeof item.email === "string"
            ? [item.email]
            : [],
      )
    : [];

const roleLabel = (role: unknown) =>
  Object.entries(ROLES).find(([name]) => name === role)?.[1].label ?? String(role);

/** What changed about someone's access, a field's name, or who set a schedule, in words: the raw details carry ids and field names. */
export function accessChanges(details: unknown): { label: string; text: string }[] {
  if (!isRecord(details)) return [];
  const { via, role } = details;
  const lines = [
    { label: "Through", text: via === "single_sign_on" ? "Single sign-on" : "" },
    {
      label: "Role",
      text:
        isRecord(role) && "to" in role
          ? role.from == null
            ? roleLabel(role.to)
            : `${roleLabel(role.from)} → ${roleLabel(role.to)}`
          : "",
    },
    { label: "New name", text: typeof details.newName === "string" ? details.newName : "" },
    { label: "Added to", text: namesIn(details.teamsAdded).join(", ") },
    { label: "Removed from", text: namesIn(details.teamsRemoved).join(", ") },
    { label: "Member", text: namesIn([details.member]).join(", ") },
    { label: "Members", text: namesIn(details.members).join(", ") },
    { label: "Schedule set by", text: namesIn([details.setBy]).join(", ") },
  ];
  return lines.filter((line) => line.text !== "");
}

function DetailsButton({ event }: { event: AuditEvent }) {
  const what = event.title ?? entityTypeLabel(event.entityType);
  const changes = accessChanges(event.details);
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={`Details: ${actionLabel(event.action)} ${what}`}
        className="rounded text-xs font-medium text-link hover:underline focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        Details
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="left" align="start" sideOffset={8} className="z-50">
          <Popover.Popup className="max-h-96 w-96 max-w-[calc(100vw-1rem)] overflow-auto rounded-lg border border-neutral-200 bg-surface p-3 shadow-lg outline-none">
            <Popover.Title className="mb-2 text-sm font-semibold text-neutral-900">
              Request details
            </Popover.Title>
            {changes.length > 0 && (
              <dl className="mb-3 space-y-1 text-sm">
                {changes.map(({ label, text }) => (
                  <div key={label} className="grid grid-cols-3 gap-2">
                    <dt className="text-neutral-500">{label}</dt>
                    <dd className="col-span-2 break-words text-neutral-900">{text}</dd>
                  </div>
                ))}
              </dl>
            )}
            <pre className="text-xs break-all whitespace-pre-wrap text-neutral-800">
              {JSON.stringify(event.details, null, 2)}
            </pre>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

const FILTERS: TableFilter<AuditEvent>[] = [
  {
    id: "action",
    label: "Action",
    options: Object.entries(ACTIONS).map(([value, { label }]) => ({ value, label })),
  },
  {
    id: "entity_type",
    label: "Item",
    options: Object.entries(ENTITY_TYPES)
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  },
];

/** The table's id, which keys its column choice in the browser. */
const TABLE_ID = "audit";

/** The route column is for when the summary is not enough: hidden until asked for. */
const DEFAULT_HIDDEN = ["route"];

export function AuditLogPage() {
  const table = useTableView({ sort: "-at", filters: ["action", "entity_type"] });
  const { data, error } = useSWR<{ events: AuditEvent[]; total: number }, ApiError>(
    `/api/audit?${table.query()}`,
    { keepPreviousData: true },
  );

  return (
    <div>
      <PageHeader
        title="Audit log"
        description="Every change made in the admin panel or through the admin API: who, what and when."
      />
      {error && !data ? (
        <Alert title="The audit log could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id={TABLE_ID}
          label="Audit log"
          defaultHidden={DEFAULT_HIDDEN}
          mode="server"
          table={table}
          columns={COLUMNS}
          rows={data?.events}
          total={data?.total}
          getRowId={(event) => event.id}
          filters={FILTERS}
          searchPlaceholder="Search item, person or route"
          skeletonColumns={5}
          empty={
            <EmptyState title="Nothing recorded yet">
              Changes to layers, maps, people and settings appear here as they are made.
            </EmptyState>
          }
        />
      )}
    </div>
  );
}
