/**
 * The audit log (/access/audit, admins, D-145): every change made through the
 * admin API, newest first, searched, filtered, sorted and paged on the server
 * (D-143). Each row says who did what to which item; the route and the request
 * details are there for when the summary is not enough.
 */
import { Collapsible } from "@base-ui/react/collapsible";
import { Popover } from "@base-ui/react/popover";
import { useState } from "react";
import { LuChevronRight } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { keyHint } from "../access/keys.tsx";
import { ROLES } from "../access/roles.tsx";
import { formatDateTime } from "../activity/shared.tsx";
import { useUsers } from "../api/access.ts";
import type { ApiError } from "../api/client.ts";
import { relativeTime } from "../notifications/format.ts";
import {
  Alert,
  Badge,
  DataTable,
  EmptyState,
  Input,
  PageHeader,
  Select,
  type TableColumn,
  type TableFilter,
  type TableViewHandle,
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
  set_listing: { label: "Changed the catalogue listing", tone: "amber" },
  complete: { label: "Finished the upload", tone: "green" },
  abort: { label: "Aborted", tone: "gray" },
  cancel: { label: "Cancelled", tone: "gray" },
  retry: { label: "Retried", tone: "blue" },
  finish: { label: "Finished loading", tone: "green" },
  duplicate: { label: "Duplicated", tone: "green" },
  publish: { label: "Published", tone: "green" },
  refresh: { label: "Refreshed", tone: "blue" },
  set_schedule: { label: "Set the schedule", tone: "blue" },
  remove_schedule: { label: "Removed the schedule", tone: "red" },
  run_schedule: { label: "Started a reload", tone: "blue" },
  scheduled_refresh: { label: "Refreshed on schedule", tone: "blue" },
  schedule_stopped: { label: "Stopped the schedule", tone: "red" },
  "recipe.create": { label: "Started a layer from other layers", tone: "green" },
  "recipe.update": { label: "Changed the recipe", tone: "blue" },
  "recipe.run": { label: "Started making the layer again", tone: "blue" },
  "recipe.stop": { label: "Stopped the recipe", tone: "red" },
  "recipe.remove": { label: "Removed the recipe", tone: "red" },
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
  set_password: { label: "Set a password", tone: "amber" },
  change_password: { label: "Changed the password", tone: "amber" },
};

const ENTITY_TYPES: Record<string, string> = {
  layer: "Layer",
  map: "Map",
  map_version: "Map version",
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
  sample: "Sample data",
  permission: "Permission",
  webhook: "Webhook",
  webhook_delivery: "Webhook message",
  feature: "Feature",
};

/** Where an action means something of its own for one type: only a version's name can change (D-217). */
const TYPE_ACTIONS: Record<string, string> = { "map_version update": "Changed the name" };

export const actionLabel = (action: string, entityType = "") =>
  TYPE_ACTIONS[`${entityType} ${action}`] ?? ACTIONS[action]?.label ?? action.replace(/_/g, " ");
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
      const { action, entityType } = row.original;
      return (
        <Badge tone={ACTIONS[action]?.tone ?? "gray"}>{actionLabel(action, entityType)}</Badge>
      );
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

const wordsIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

const roleLabel = (role: unknown) =>
  Object.entries(ROLES).find(([name]) => name === role)?.[1].label ?? String(role);

const THROUGH: Record<string, string> = {
  single_sign_on: "Single sign-on",
  invite_link: "Invite link",
  reset_link: "Reset link",
};

/** What the details say, in words: the raw ones carry ids and field names. */
export function accessChanges(details: unknown): { label: string; text: string }[] {
  if (!isRecord(details)) return [];
  const { via, role } = details;
  const lines = [
    { label: "Through", text: (typeof via === "string" && THROUGH[via]) || "" },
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
    { label: "Deleted with", text: namesIn([details.withUser]).join(", ") },
    { label: "Set up by", text: namesIn([details.setUpBy]).join(", ") },
    { label: "Changed", text: wordsIn(details.changed).join(", ") },
    {
      label: "File",
      text: isRecord(details.upload) ? (wordsIn([details.upload.filename])[0] ?? "") : "",
    },
    { label: "Type", text: wordsIn([details.type])[0] ?? "" },
  ];
  return lines.filter((line) => line.text !== "");
}

/** The layer of a feature or style, say, and its page. */
function parentOf(details: unknown): { type: string; href: string } | null {
  if (!isRecord(details) || !isRecord(details.parent)) return null;
  const { type, id } = details.parent;
  if (typeof type !== "string" || typeof id !== "string") return null;
  const href = entityHref({ entityType: type, entityId: id, action: "" });
  return href === null ? null : { type: entityTypeLabel(type).toLowerCase(), href };
}

function DetailsButton({ event }: { event: AuditEvent }) {
  const what = event.title ?? entityTypeLabel(event.entityType);
  const changes = accessChanges(event.details);
  const parent = parentOf(event.details);
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={`Details: ${actionLabel(event.action, event.entityType)} ${what}`}
        className="rounded text-xs font-medium text-link hover:underline focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        Details
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="left" align="start" sideOffset={8} className="z-50">
          <Popover.Popup className="max-h-96 w-96 max-w-[calc(100vw-1rem)] overflow-auto rounded-lg border border-neutral-200 bg-surface p-3 shadow-lg outline-none">
            <Popover.Title className="mb-2 text-sm font-semibold text-neutral-900">
              Details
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
            {parent && (
              <p className="mb-3 text-sm">
                <Link href={parent.href} className="font-medium text-link hover:underline">
                  Open the {parent.type} it belongs to
                </Link>
              </p>
            )}
            {/* Folded when the words above say it already. */}
            <Collapsible.Root defaultOpen={changes.length === 0 && !parent}>
              <Collapsible.Trigger className="flex items-center gap-1 rounded text-xs font-medium text-neutral-600 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600 [&[data-panel-open]>svg]:rotate-90">
                <LuChevronRight className="size-3.5" aria-hidden />
                Raw data
              </Collapsible.Trigger>
              <Collapsible.Panel>
                <pre className="mt-2 text-xs break-all whitespace-pre-wrap text-neutral-800">
                  {`${event.method} ${event.route} → ${event.status}\n${JSON.stringify(event.details, null, 2)}`}
                </pre>
              </Collapsible.Panel>
            </Collapsible.Root>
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
    id: "entityType",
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

/** `YYYY-MM-DD` of the day `ago` days before today, here. */
const dayBefore = (ago: number) => {
  const day = new Date();
  day.setDate(day.getDate() - ago);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
};

/** The start of a day here, or of the one `after` days later, as the API wants it. */
export function dayStart(date: string, after = 0): string | undefined {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) ?? [];
  const start = new Date(Number(year), Number(month) - 1, Number(day) + after);
  return year && !Number.isNaN(start.getTime()) ? start.toISOString() : undefined;
}

const SPANS = [
  { value: "0", label: "Today" },
  { value: "6", label: "Last 7 days" },
  { value: "29", label: "Last 30 days" },
];

/** When: a span up to today, or two days to choose. The URL has the days themselves. */
function WhenFilter({ table }: { table: TableViewHandle }) {
  const { from = "", to = "" } = table.view.filters;
  const span = to ? undefined : SPANS.find(({ value }) => dayBefore(Number(value)) === from);
  const [choosing, setChoosing] = useState(false);
  const dates = choosing || (!span && (from !== "" || to !== ""));
  return (
    <>
      <Select
        aria-label="When"
        className="!w-auto min-w-36"
        value={dates ? "dates" : (span?.value ?? "")}
        options={[
          { value: "", label: "When: all" },
          ...SPANS,
          { value: "dates", label: "Between dates" },
        ]}
        onValueChange={(value) => {
          setChoosing(value === "dates");
          if (value !== "dates") {
            table.update({ filters: { from: value && dayBefore(Number(value)), to: "" } });
          }
        }}
      />
      {dates && (
        <span className="flex items-center gap-2">
          <Input
            type="date"
            aria-label="From"
            className="!w-auto"
            value={from}
            max={to || undefined}
            onChange={(event) => table.update({ filters: { from: event.target.value } })}
          />
          <span className="text-sm text-neutral-600">to</span>
          <Input
            type="date"
            aria-label="To"
            className="!w-auto"
            value={to}
            min={from || undefined}
            onChange={(event) => table.update({ filters: { to: event.target.value } })}
          />
        </span>
      )}
    </>
  );
}

export function AuditLogPage() {
  const table = useTableView({
    sort: "-at",
    filters: ["action", "entityType", "actor", "from", "to"],
  });
  const users = useUsers();
  const people: TableFilter<AuditEvent> = {
    id: "actor",
    label: "Who",
    options: (users.data?.users ?? [])
      .map((user) => ({ value: user.id, label: user.email }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
  const { from = "", to = "" } = table.view.filters;
  const { data, error } = useSWR<{ events: AuditEvent[]; total: number }, ApiError>(
    `/api/audit?${table.query({ from: dayStart(from) ?? "", to: dayStart(to, 1) ?? "" })}`,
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
          filters={[people, ...FILTERS]}
          toolbar={<WhenFilter table={table} />}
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
