/**
 * Where a remote layer's secret goes besides the server of its address (D-223):
 * the question before the server sends it to another one, and what the Proxy
 * section says about it.
 */
import { type ReactNode, useState } from "react";
import { ApiError } from "../api/client.ts";
import type { RemoteSource } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, ConfirmDialog } from "../ui/index.tsx";
import { serverOf } from "./remote.ts";

/** The server the API asks about, or null for any other error. */
function unconfirmed(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== "secret_host_unconfirmed") return null;
  const { origin } = error.details;
  return typeof origin === "string" ? origin : null;
}

/**
 * `confirmed(send)` sends, and sends again with the server's name when the API
 * asks about it and the person agrees. Otherwise the API's error is thrown.
 */
export function useSecretOrigin(): {
  confirmed: <T>(send: (secretOrigin?: string) => Promise<T>) => Promise<T>;
  dialog: ReactNode;
} {
  const [asked, setAsked] = useState<{ origin: string; answer: (yes: boolean) => void }>();
  const answer = (yes: boolean) => {
    asked?.answer(yes);
    setAsked(undefined);
  };
  return {
    async confirmed(send) {
      try {
        return await send();
      } catch (error) {
        const origin = unconfirmed(error);
        if (origin === null) throw error;
        const yes = await new Promise<boolean>((resolve) => setAsked({ origin, answer: resolve }));
        if (!yes) throw error;
        return send(origin);
      }
    },
    dialog: (
      <ConfirmDialog
        open={asked !== undefined}
        onOpenChange={(open) => !open && answer(false)}
        title="Send the secret there too?"
        confirmLabel="Send it there"
        onConfirm={() => answer(true)}
      >
        <p>
          The address is on one server, but it says that the tiles are on another:{" "}
          <span className="font-mono break-all text-neutral-900">{asked?.origin}</span>
        </p>
        <p className="mt-2">
          {APP_NAME} would send it the secret with every tile. Agree only if it belongs to the same
          service.
        </p>
      </ConfirmDialog>
    ),
  };
}

/** What becomes of a stored secret whose tiles are on another server. */
export function SecretGoesTo({ remote }: { remote: RemoteSource }) {
  const rules = [...(remote.headerRules ?? []), ...(remote.queryRules ?? [])];
  const used = remote.hasSecret && rules.some((rule) => rule.value?.includes("{secret}"));
  if (!used || remote.protocol !== "tilejson") return null;
  const from = serverOf(remote.url);
  const to = serverOf(remote.urlTemplate);
  if (from === null || to === null || from === to) return null;
  if (from.startsWith("https:") && !to.startsWith("https:")) {
    return (
      <Alert tone="warning" title="This layer's tiles are not loaded">
        The address is https, but its tiles are http, where others could read the secret. Ask the
        service for https tiles, or take the secret out of the rules.
      </Alert>
    );
  }
  return (
    <p className="mt-1 text-xs text-neutral-600">
      The secret also goes to <span className="font-mono">{to}</span>, where the tiles are.
      {remote.options?.secretOrigin !== to &&
        ` Nobody has confirmed that: ${APP_NAME} asks when you next save the source or the rules. If it shouldn't get the secret, remove it.`}
    </p>
  );
}
