/**
 * The webhooks of someone who is about to be no admin any more (D-224): they go on
 * sending unless the admin ticks the box, and the server then turns them off
 * together with the change. Nothing is shown when there are none.
 */
import { useEffect, useState } from "react";
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { UserJson, Webhook } from "../api/types.ts";
import { hostOf, WEBHOOKS_KEY } from "../settings/webhooks.ts";
import { Alert, Checkbox } from "../ui/index.tsx";

export interface PersonWebhooksState {
  /** Those that are on. */
  webhooks: Webhook[];
  loading: boolean;
  failed: boolean;
  ticked: boolean;
  setTicked: (ticked: boolean) => void;
  /** To send with the change: the box is ticked, and there is something to turn off. */
  turnOff: boolean;
}

/** What these people set up; nothing while the change is not one that `matters`. */
export function usePersonWebhooks(
  users: Pick<UserJson, "id">[],
  matters = true,
): PersonWebhooksState {
  const { data, error } = useSWR<{ webhooks: Webhook[] }, ApiError>(matters ? WEBHOOKS_KEY : null);
  const [ticked, setTicked] = useState(false);
  const ids = new Set(users.map((user) => user.id));
  const webhooks = matters
    ? (data?.webhooks ?? []).filter((w) => w.enabled && w.createdBy && ids.has(w.createdBy.id))
    : [];
  return {
    webhooks,
    loading: matters && !data && !error,
    failed: matters && !data && error !== undefined,
    ticked,
    setTicked,
    turnOff: ticked && webhooks.length > 0,
  };
}

interface Props {
  state: PersonWebhooksState;
  /** More than one person: each webhook says whose it is. */
  several?: boolean;
  disabled?: boolean;
}

export function PersonWebhooks(props: Props) {
  if (props.state.failed) {
    return (
      <Alert tone="warning">
        Their webhooks could not be looked up. Any they set up keep sending. You can turn them off
        under Integrations › Webhooks.
      </Alert>
    );
  }
  return props.state.webhooks.length > 0 ? <Offer {...props} /> : null;
}

function Offer({
  state: { webhooks, ticked, setTicked },
  several = false,
  disabled = false,
}: Props) {
  // The box is empty each time the list is shown.
  useEffect(() => () => setTicked(false), [setTicked]);
  const title = several ? "Webhooks these people set up" : "Webhooks this person set up";
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-neutral-900">{title}</h3>
      <ul
        aria-label={title}
        className="max-h-32 list-disc overflow-y-auto pl-5 text-sm break-words text-neutral-700"
      >
        {webhooks.map((webhook) => (
          <li key={webhook.id}>
            {webhook.name} <span className="font-mono text-xs">({hostOf(webhook.url)})</span>
            {several && webhook.createdBy?.name && `, by ${webhook.createdBy.name}`}
          </li>
        ))}
      </ul>
      <Checkbox
        checked={ticked}
        onCheckedChange={setTicked}
        disabled={disabled}
        label="Turn these off too"
        description="Otherwise they keep sending."
      />
    </section>
  );
}
