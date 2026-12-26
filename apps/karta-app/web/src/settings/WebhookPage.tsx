/**
 * One webhook (/settings/webhooks/:id, admins, D-177): its settings, a test, a
 * new secret, on and off, and its deliveries of the last 30 days, newest first,
 * each of which can be sent again.
 */
import { type ReactNode, useEffect, useState } from "react";
import { LuKeyRound, LuPencil, LuPower, LuSend, LuTrash2 } from "react-icons/lu";
import useSWR from "swr";
import useSWRInfinite from "swr/infinite";
import { Link, useLocation } from "wouter";
import { formatDateTime, POLL_MS } from "../activity/shared.tsx";
import { type ApiError, api } from "../api/client.ts";
import type { Layer, Webhook, WebhookDelivery, WebhookWithSecret } from "../api/types.ts";
import { formatRelative, RelativeTime } from "../layers/PublishingTab.tsx";
import { shownAddress } from "../layers/schedule.ts";
import { Card } from "../layers/shared.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  Spinner,
  TableSkeleton,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { SetUpBy } from "./SetUpBy.tsx";
import { WebhookDialog, WebhookSecretDialog } from "./webhookDialogs.tsx";
import {
  DELIVERY_STATUS,
  type DeliveriesPage,
  deliveriesUrl,
  eventLabel,
  layersText,
  subjectHref,
  WEBHOOKS_KEY,
  webhookMessage,
  webhookPath,
  webhookState,
} from "./webhooks.ts";

const CRUMBS = [{ label: "Webhooks", href: "/settings/webhooks" }];

export function WebhookPage({ id }: { id: string }) {
  const { data, error, mutate } = useSWR<{ webhooks: Webhook[] }, ApiError>(WEBHOOKS_KEY);
  const webhook = data?.webhooks.find((item) => item.id === id);
  if (webhook) return <WebhookDetail key={id} webhook={webhook} reload={() => mutate()} />;
  return (
    <div>
      <PageHeader title="Webhook" breadcrumbs={[...CRUMBS, { label: "Webhook" }]} />
      {data ? (
        <EmptyState
          title="Webhook not found"
          action={
            <Link href="/settings/webhooks" className="text-sm text-link hover:underline">
              Back to webhooks
            </Link>
          }
        >
          It may have been deleted.
        </EmptyState>
      ) : error ? (
        <Alert title="The webhook could not be loaded">{error.message}</Alert>
      ) : (
        <div className="flex justify-center py-12">
          <Spinner label="Loading the webhook" />
        </div>
      )}
    </div>
  );
}

type Action = "test" | "switch" | "rotate" | "delete";

function WebhookDetail({ webhook, reload }: { webhook: Webhook; reload: () => Promise<unknown> }) {
  const [, navigate] = useLocation();
  const [dialog, setDialog] = useState<"edit" | "rotate" | "delete" | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const deliveries = useDeliveries(webhook.id);
  const state = webhookState(webhook);
  const path = webhookPath(webhook.id);
  const close = () => setDialog(null);

  async function act(what: Action, work: () => Promise<void>) {
    setBusy(what);
    try {
      await work();
    } catch (caught) {
      toast.error(webhookMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  const test = () =>
    act("test", async () => {
      // Answers after the one try, up to 10 seconds.
      const answer = await api<{ delivery: WebhookDelivery }>(`${path}/test`, { method: "POST" });
      const { status, error, responseStatus } = answer.delivery;
      if (status === "delivered") toast.success("The test was delivered.");
      else {
        toast.error(
          error ?? (responseStatus ? `The address answered HTTP ${responseStatus}.` : undefined),
          "The test was not delivered",
        );
      }
      await Promise.all([deliveries.mutate(), reload()]);
    });

  const turn = (enabled: boolean) =>
    act("switch", async () => {
      await api<unknown>(path, { method: "PATCH", body: { enabled } });
      await reload();
      toast.success(enabled ? "The webhook is on." : "The webhook is off.");
    });

  const rotate = () =>
    act("rotate", async () => {
      const answer = await api<WebhookWithSecret>(`${path}/rotate-secret`, { method: "POST" });
      close();
      setSecret(answer.secret);
      await reload();
    });

  const remove = () =>
    act("delete", async () => {
      await api<unknown>(path, { method: "DELETE" });
      toast.success(`“${webhook.name}” was deleted.`);
      navigate("/settings/webhooks");
      await reload();
    });

  return (
    <div>
      <PageHeader
        title={webhook.name}
        breadcrumbs={[...CRUMBS, { label: webhook.name }]}
        badges={<Badge tone={state.tone}>{state.label}</Badge>}
        actions={
          <>
            <Button onClick={() => void test()} busy={busy === "test"} disabled={busy !== null}>
              {busy !== "test" && <LuSend className="size-4" aria-hidden />}
              Send a test
            </Button>
            <Button onClick={() => setDialog("edit")}>
              <LuPencil className="size-4" aria-hidden />
              Edit
            </Button>
          </>
        }
        menu={[
          {
            label: webhook.enabled ? "Turn off" : "Turn on",
            icon: <LuPower className="size-4" aria-hidden />,
            disabled: busy !== null,
            onSelect: () => void turn(!webhook.enabled),
          },
          {
            label: "New secret",
            icon: <LuKeyRound className="size-4" aria-hidden />,
            onSelect: () => setDialog("rotate"),
          },
          {
            label: "Delete webhook",
            danger: true,
            icon: <LuTrash2 className="size-4" aria-hidden />,
            onSelect: () => setDialog("delete"),
          },
        ]}
      />
      <div className="space-y-6">
        {webhook.stopped ? (
          <Alert title="Turned off because messages could not be delivered">
            <p>Check the address and the last answers below, then turn it on.</p>
            <div className="mt-2">
              <Button onClick={() => void turn(true)} disabled={busy !== null}>
                Turn on again
              </Button>
            </div>
          </Alert>
        ) : (
          webhook.enabled &&
          webhook.failingSince && (
            <Alert tone="warning">
              Nothing was delivered since {formatDateTime(webhook.failingSince)}. After 5 days
              without one, the webhook is turned off.
            </Alert>
          )
        )}
        <SettingsCard webhook={webhook} />
        <DeliveriesCard webhook={webhook} deliveries={deliveries} />
      </div>
      {dialog === "edit" && (
        <WebhookDialog
          webhook={webhook}
          onClose={close}
          onDone={async () => {
            await reload();
            close();
            toast.success("Saved.");
          }}
        />
      )}
      <ConfirmDialog
        open={dialog === "rotate"}
        onOpenChange={(open) => !open && busy === null && close()}
        title="Make a new secret?"
        confirmLabel="Make a new secret"
        busy={busy === "rotate"}
        onConfirm={() => void rotate()}
      >
        Messages are signed with the new secret at once. The receiver refuses them until it has it.
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={(open) => !open && busy === null && close()}
        title={`Delete “${webhook.name}”?`}
        confirmLabel="Delete webhook"
        tone="danger"
        busy={busy === "delete"}
        onConfirm={() => void remove()}
      >
        Its deliveries are deleted too, and messages still waiting are not sent.
      </ConfirmDialog>
      <WebhookSecretDialog
        title="New signing secret"
        secret={secret}
        onClose={() => setSecret(null)}
      />
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 min-w-0 break-words text-neutral-900">{children}</dd>
    </div>
  );
}

function SettingsCard({ webhook }: { webhook: Webhook }) {
  const { layerIds } = webhook;
  const layers = useSWR<{ layers: Layer[] }, ApiError>(layerIds ? "/api/layers" : null);
  const chosen = layerIds?.map((id) => ({
    id,
    layer: layers.data?.layers.find((layer) => layer.id === id),
  }));
  return (
    <Card title="Settings">
      <dl className="divide-y divide-neutral-100 text-sm">
        <Row label="Address">
          <span className="font-mono text-xs break-all">{shownAddress(webhook.url)}</span>
        </Row>
        <Row label="Events">{webhook.events.map(eventLabel).join(", ")}</Row>
        <Row label="Layers">
          {!chosen || !layers.data ? (
            layersText(layerIds)
          ) : (
            <ul>
              {chosen.map(({ id, layer }) => (
                <li key={id}>
                  {layer ? (
                    <Link href={`/layers/${id}`} className="text-link hover:underline">
                      {layer.title}
                    </Link>
                  ) : (
                    <span className="text-neutral-500">A deleted layer</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Row>
        <Row label="Set up by">
          <SetUpBy webhook={webhook} />
        </Row>
        <Row label="Added">{formatDateTime(webhook.createdAt)}</Row>
      </dl>
    </Card>
  );
}

/** A message sent this soon is worth waiting for: a data change waits a minute for more of them. */
const SOON_MS = 70_000;

const isMoving = (delivery: WebhookDelivery) =>
  delivery.status === "pending" &&
  (delivery.nextAttemptAt === null || Date.parse(delivery.nextAttemptAt) < Date.now() + SOON_MS);

/** The deliveries, a page at a time; read again every 2 s while one is about to be sent. */
function useDeliveries(id: string) {
  const [pollMs, setPollMs] = useState(0);
  const result = useSWRInfinite<DeliveriesPage, ApiError>(
    (index, previous: DeliveriesPage | null) => {
      if (index === 0) return deliveriesUrl(id);
      return previous?.next ? deliveriesUrl(id, previous.next) : null;
    },
    { refreshInterval: pollMs },
  );
  const moving = result.data?.some((page) => page.deliveries.some(isMoving)) ?? false;
  useEffect(() => setPollMs(moving ? POLL_MS : 0), [moving]);
  return result;
}

const HEAD = "py-2 pr-3 font-medium";

function DeliveriesCard({
  webhook,
  deliveries: { data, error, size, setSize, isLoading, isValidating, mutate },
}: {
  webhook: Webhook;
  deliveries: ReturnType<typeof useDeliveries>;
}) {
  const [sending, setSending] = useState<string | null>(null);
  const rows = data?.flatMap((page) => page.deliveries) ?? [];
  const last = data?.[data.length - 1];
  const loadingMore = isValidating && data !== undefined && size > data.length;

  async function resend(delivery: WebhookDelivery) {
    setSending(delivery.id);
    try {
      await api<unknown>(
        `${webhookPath(webhook.id)}/deliveries/${encodeURIComponent(delivery.id)}/resend`,
        { method: "POST" },
      );
      await mutate();
      toast.success("The message is being sent again.");
    } catch (caught) {
      toast.error(webhookMessage(caught));
    } finally {
      setSending(null);
    }
  }

  return (
    <Card
      title="Deliveries"
      description="The messages of the last 30 days, newest first. A failed one is tried again for about a day."
      actions={
        data && (
          <Button variant="ghost" onClick={() => void mutate()}>
            Refresh
          </Button>
        )
      }
    >
      {isLoading && !data ? (
        <TableSkeleton label="Loading deliveries" columns={4} framed={false} />
      ) : error && !data ? (
        <Alert title="The deliveries could not be loaded">{error.message}</Alert>
      ) : rows.length === 0 ? (
        <p className="text-sm text-neutral-600">
          Nothing sent yet. Send a test to see whether the address answers.
        </p>
      ) : (
        <>
          {!webhook.enabled && (
            <p className="mb-2 text-sm text-neutral-600">
              Turn the webhook on to send a message again.
            </p>
          )}
          <div className="relative overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <caption className="sr-only">Deliveries</caption>
              <thead className="text-xs text-neutral-500 uppercase">
                <tr>
                  <th scope="col" className={HEAD}>
                    When
                  </th>
                  <th scope="col" className={HEAD}>
                    Event
                  </th>
                  <th scope="col" className={HEAD}>
                    Status
                  </th>
                  <th scope="col" className={HEAD}>
                    Answer
                  </th>
                  <th scope="col" className="py-2">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {rows.map((delivery) => (
                  <DeliveryRow
                    key={delivery.id}
                    delivery={delivery}
                    busy={sending === delivery.id}
                    disabled={sending !== null || !webhook.enabled}
                    onResend={() => void resend(delivery)}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {error && <Alert>{error.message}</Alert>}
          {last?.next && (
            <div className="mt-3 flex justify-center">
              <Button busy={loadingMore} onClick={() => void setSize(size + 1)}>
                Load more
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function DeliveryRow({
  delivery,
  busy,
  disabled,
  onResend,
}: {
  delivery: WebhookDelivery;
  busy: boolean;
  disabled: boolean;
  onResend: () => void;
}) {
  const status = DELIVERY_STATUS[delivery.status];
  const href = subjectHref(delivery);
  const label = eventLabel(delivery.event);
  const { attempts, nextAttemptAt } = delivery;
  return (
    <tr className="align-top">
      <td className="py-2 pr-3 whitespace-nowrap text-neutral-700">
        <RelativeTime iso={delivery.createdAt} />
      </td>
      <td className="py-2 pr-3 text-neutral-900">
        {label}
        {delivery.title && (
          <span className="block max-w-64 truncate text-xs" title={delivery.title}>
            {href ? (
              <Link href={href} className="text-link hover:underline">
                {delivery.title}
              </Link>
            ) : (
              <span className="text-neutral-600">{delivery.title}</span>
            )}
          </span>
        )}
      </td>
      <td className="py-2 pr-3">
        <Badge tone={status.tone}>{status.label}</Badge>
        {(attempts > 1 || (delivery.status === "pending" && attempts > 0)) && (
          <span className="block text-xs text-neutral-600">
            {attempts} {attempts === 1 ? "try" : "tries"}
            {delivery.status === "pending" &&
              nextAttemptAt &&
              `, next ${formatRelative(nextAttemptAt)}`}
          </span>
        )}
      </td>
      <td className="max-w-64 py-2 pr-3 break-words text-neutral-700">
        {delivery.responseStatus !== null && `HTTP ${delivery.responseStatus}`}
        {delivery.error && <span className="block text-xs text-neutral-600">{delivery.error}</span>}
        {delivery.responseStatus === null && !delivery.error && "—"}
      </td>
      <td className="py-2 text-right">
        {!isMoving(delivery) && (
          <Button
            variant="ghost"
            busy={busy}
            disabled={disabled}
            aria-label={`Send again: ${label}${delivery.title ? `, ${delivery.title}` : ""}, ${formatDateTime(delivery.createdAt)}`}
            onClick={onResend}
          >
            Send again
          </Button>
        )}
      </td>
    </tr>
  );
}
