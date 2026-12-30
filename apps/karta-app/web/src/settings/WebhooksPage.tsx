/**
 * Integrations › Webhooks (/settings/webhooks, admins, D-177): the addresses that
 * are told what changed, each with its state and last delivery. Adding one shows
 * its signing secret once. The list shows an address's host only.
 */
import { useEffect, useState } from "react";
import { LuPlus } from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation, useSearch } from "wouter";
import type { ApiError } from "../api/client.ts";
import type { Webhook } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { RelativeTime } from "../layers/PublishingTab.tsx";
import {
  Alert,
  Badge,
  Button,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import { IntegrationsTabs } from "./IntegrationsTabs.tsx";
import { SecretsKeyHelp } from "./SecretsKeyHelp.tsx";
import { SetUpBy } from "./SetUpBy.tsx";
import { WebhookDialog, WebhookSecretDialog } from "./webhookDialogs.tsx";
import {
  DELIVERY_STATUS,
  eventsText,
  hostOf,
  layersText,
  WEBHOOKS_KEY,
  webhookState,
} from "./webhooks.ts";

const COLUMNS: TableColumn<Webhook>[] = [
  {
    id: "name",
    header: "Name",
    accessorFn: (webhook) => webhook.name.toLowerCase(),
    enableSorting: true,
    enableHiding: false,
    cell: ({ row: { original: webhook } }) => (
      <Link
        href={`/settings/webhooks/${webhook.id}`}
        className="font-medium text-link hover:underline"
      >
        {webhook.name}
      </Link>
    ),
  },
  {
    id: "state",
    header: "State",
    accessorFn: (webhook) => webhookState(webhook).label,
    enableSorting: true,
    cell: ({ row }) => {
      const state = webhookState(row.original);
      return <Badge tone={state.tone}>{state.label}</Badge>;
    },
  },
  {
    id: "host",
    header: "Host",
    meta: { className: "font-mono text-xs text-neutral-700" },
    cell: ({ row }) => hostOf(row.original.url),
  },
  {
    id: "events",
    header: "Events",
    meta: { className: "text-neutral-700" },
    cell: ({ row }) => eventsText(row.original.events),
  },
  {
    id: "layers",
    header: "Layers",
    meta: { className: "text-neutral-700" },
    cell: ({ row }) => layersText(row.original.layerIds),
  },
  {
    id: "creator",
    header: "Set up by",
    accessorFn: (webhook) => webhook.createdBy?.name?.toLowerCase() ?? "",
    enableSorting: true,
    meta: { className: "text-neutral-700" },
    cell: ({ row }) => <SetUpBy webhook={row.original} />,
  },
  {
    id: "last",
    header: "Last delivery",
    accessorFn: (webhook) => webhook.lastDelivery?.at ?? "",
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-700" },
    cell: ({ row: { original: webhook } }) =>
      webhook.lastDelivery ? (
        <span className="flex items-center gap-2">
          <Badge tone={DELIVERY_STATUS[webhook.lastDelivery.status].tone}>
            {DELIVERY_STATUS[webhook.lastDelivery.status].label}
          </Badge>
          <RelativeTime iso={webhook.lastDelivery.at} />
        </span>
      ) : (
        <span className="text-neutral-500">None yet</span>
      ),
  },
];

const FILTERS: TableFilter<Webhook>[] = [
  {
    id: "state",
    label: "State",
    options: [
      { value: "on", label: "On" },
      { value: "failing", label: "Failing" },
      { value: "stopped", label: "Stopped" },
      { value: "off", label: "Off" },
    ],
    value: (webhook) => webhookState(webhook).value,
  },
];

export function WebhooksPage() {
  const { data, error, mutate } = useSWR<{ webhooks: Webhook[]; canAdd?: boolean }, ApiError>(
    WEBHOOKS_KEY,
  );
  const noKey = data?.canAdd === false;
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const search = useSearch();
  const [location, navigate] = useLocation();
  const table = useTableView({ sort: "name", filters: ["state"] });

  // ?add=1 (from the command palette) opens New webhook once, then leaves the URL.
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("add") !== "1") return;
    params.delete("add");
    const rest = params.toString();
    navigate(rest ? `${location}?${rest}` : location, { replace: true });
    setAdding(true);
  }, [search, location, navigate]);

  const stopped = (data?.webhooks ?? []).filter((webhook) => webhook.stopped);
  return (
    <div>
      <PageHeader
        title="Integrations"
        description={`Tell other systems when layers and maps change, so they don't have to ask ${APP_NAME}.`}
        actions={
          <Button variant="primary" disabled={noKey} onClick={() => setAdding(true)}>
            <LuPlus className="size-4" aria-hidden />
            New webhook
          </Button>
        }
      />
      <IntegrationsTabs current="webhooks" />
      {noKey && (
        <div className="mb-4">
          <SecretsKeyHelp what="Each webhook has a secret that proves its messages are real." />
        </div>
      )}
      {stopped.length > 0 && (
        <div className="mb-4">
          <Alert tone="warning">
            Turned off because messages could not be delivered:{" "}
            {stopped.map((webhook) => `“${webhook.name}”`).join(", ")}. Open it to see why.
          </Alert>
        </div>
      )}
      {error && !data ? (
        <Alert title="The webhooks could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="webhooks"
          label="Webhooks"
          mode="client"
          table={table}
          columns={COLUMNS}
          rows={data?.webhooks}
          getRowId={(webhook) => webhook.id}
          rowLabel={(webhook) => webhook.name}
          filters={FILTERS}
          searchPlaceholder="Search names and hosts"
          searchText={(webhook) => `${webhook.name} ${hostOf(webhook.url)}`}
          skeletonColumns={4}
          empty={
            <EmptyState title="No webhooks">
              {noKey
                ? "You can add one once the server has its key."
                : "Add one to send a message to another system when something changes."}
            </EmptyState>
          }
        />
      )}
      {adding && !noKey && (
        <WebhookDialog
          webhook={null}
          onClose={() => setAdding(false)}
          onDone={(_webhook, created) => {
            setAdding(false);
            setSecret(created);
            void mutate();
          }}
        />
      )}
      <WebhookSecretDialog title="Webhook added" secret={secret} onClose={() => setSecret(null)} />
    </div>
  );
}
