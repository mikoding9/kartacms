/** The webhook dialogs (D-177): add and edit, and the signing secret, shown once. */
import { Dialog } from "@base-ui/react/dialog";
import { useId, useMemo, useState } from "react";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import type { Layer, Webhook, WebhookEvent, WebhookWithSecret } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import {
  Alert,
  Button,
  Checkbox,
  CopyField,
  Fieldset,
  FormDialog,
  MultiSelectField,
  Radio,
  RadioGroup,
  TextField,
} from "../ui/index.tsx";
import {
  EVENT_GROUPS,
  formForWebhook,
  hasLayerEvents,
  WEBHOOKS_KEY,
  type WebhookErrors,
  type WebhookForm,
  webhookInput,
  webhookMessage,
  webhookPath,
} from "./webhooks.ts";

/** Add a webhook, or edit one. `secret` comes only with a new one. */
export function WebhookDialog({
  webhook,
  onClose,
  onDone,
}: {
  webhook: Webhook | null;
  onClose: () => void;
  onDone: (webhook: Webhook, secret: string | null) => void | Promise<void>;
}) {
  const [form, setForm] = useState<WebhookForm>(() => formForWebhook(webhook));
  const [errors, setErrors] = useState<WebhookErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const eventsErrorId = useId();
  const layerEvents = hasLayerEvents(form.events);
  const picking = layerEvents && form.chosen;
  const layers = useSWR<{ layers: Layer[] }, ApiError>(picking ? "/api/layers" : null);
  const options = useMemo(
    () =>
      (layers.data?.layers ?? [])
        .map((layer) => ({ value: layer.id, label: `${layer.title} (${layer.slug})` }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [layers.data],
  );

  const set = (change: Partial<WebhookForm>) => {
    setForm((current) => ({ ...current, ...change }));
    setErrors({});
    setFormError(null);
  };
  const tick = (event: WebhookEvent, on: boolean) =>
    set({
      events: on ? [...form.events, event] : form.events.filter((item) => item !== event),
    });

  async function submit() {
    const known = layers.data ? new Set(layers.data.layers.map((layer) => layer.id)) : null;
    const checked = webhookInput(form, known);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setBusy(true);
    setErrors({});
    setFormError(null);
    try {
      if (webhook) {
        const answer = await api<{ webhook: Webhook }>(webhookPath(webhook.id), {
          method: "PATCH",
          body: checked.input,
        });
        await onDone(answer.webhook, null);
      } else {
        const answer = await api<WebhookWithSecret>(WEBHOOKS_KEY, {
          method: "POST",
          body: checked.input,
        });
        await onDone(answer.webhook, answer.secret);
      }
    } catch (caught) {
      if (caught instanceof ApiError && /^(url_|invalid_url)/.test(caught.code)) {
        setErrors({ url: caught.message });
      } else setFormError(webhookMessage(caught));
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={webhook ? "Edit webhook" : "New webhook"}
      description={`${APP_NAME} sends a signed message to the address when something happens.`}
      submitLabel={webhook ? "Save" : "Add webhook"}
      busy={busy}
      onSubmit={() => void submit()}
    >
      <TextField
        label="Name"
        value={form.name}
        error={errors.name}
        autoComplete="off"
        onChange={(event) => set({ name: event.target.value })}
      />
      <TextField
        label="Address"
        placeholder="https://example.org/hooks/karta"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        value={form.url}
        error={errors.url}
        onChange={(event) => set({ url: event.target.value })}
      />
      <Fieldset
        legend="Events"
        className="space-y-3"
        aria-describedby={errors.events ? eventsErrorId : undefined}
      >
        {EVENT_GROUPS.map((group) => (
          <Fieldset
            key={group.legend}
            legend={group.legend}
            legendClassName="mb-1 text-xs font-medium text-neutral-500"
            className="space-y-1.5"
          >
            {group.events.map((event) => (
              <Checkbox
                key={event.value}
                label={event.label}
                description={event.description}
                checked={form.events.includes(event.value)}
                onCheckedChange={(on) => tick(event.value, on)}
              />
            ))}
          </Fieldset>
        ))}
        {errors.events && (
          <p id={eventsErrorId} role="alert" className="text-xs text-red-600">
            {errors.events}
          </p>
        )}
      </Fieldset>
      {layerEvents && (
        <Fieldset legend="Which layers" className="space-y-2">
          <RadioGroup
            aria-label="Which layers"
            value={form.chosen ? "chosen" : "all"}
            onValueChange={(next) => set({ chosen: next === "chosen" })}
            className="space-y-1.5"
          >
            <Radio value="all" label="All layers" description="Also the ones added later." />
            <Radio
              value="chosen"
              label="Chosen layers"
              description="And the failed jobs of those layers. Map events come for every map."
            />
          </RadioGroup>
          {picking &&
            (layers.error && !layers.data ? (
              <Alert title="The layers could not be loaded">{layers.error.message}</Alert>
            ) : (
              <MultiSelectField
                label="Layers"
                placeholder={layers.data ? "Search layers" : "Loading…"}
                value={form.layerIds}
                options={options}
                error={errors.layerIds}
                // Picking before the list is there would drop the stored choice.
                disabled={!layers.data}
                onValueChange={(layerIds) => set({ layerIds })}
              />
            ))}
        </Fieldset>
      )}
      {formError && <Alert>{formError}</Alert>}
    </FormDialog>
  );
}

/** The signing secret, once: after adding a webhook, and after making a new secret. */
export function WebhookSecretDialog({
  secret,
  title,
  onClose,
}: {
  secret: string | null;
  title: string;
  onClose: () => void;
}) {
  return (
    // A click outside doesn't close it: the secret can't be shown again.
    <Dialog.Root
      open={secret !== null}
      disablePointerDismissal
      onOpenChange={(open) => !open && onClose()}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 max-h-[calc(100dvh-2rem)] w-[min(34rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">{title}</Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            The receiver uses this secret to check that a message comes from {APP_NAME}.
          </Dialog.Description>
          <div className="mt-4 space-y-4">
            <Alert tone="success" title="Copy the secret now">
              It will not be shown again. If you lose it, make a new one.
            </Alert>
            <CopyField label="Signing secret" value={secret ?? ""} />
            <p className="text-sm text-neutral-600">
              Messages are signed as the Standard Webhooks specification says, so its libraries can
              check them.
            </p>
            <div className="flex justify-end">
              <Button variant="primary" onClick={onClose}>
                Done
              </Button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
