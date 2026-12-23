/**
 * Signing as the Standard Webhooks specification says (D-177): HMAC-SHA256 of
 * `<id>.<timestamp>.<body>` under the bytes behind the secret's `whsec_`.
 */
import { createHmac, randomBytes } from "node:crypto";

const PREFIX = "whsec_";

export const newWebhookSecret = (): string => PREFIX + randomBytes(32).toString("base64");

/** The three headers of one attempt. `body` must be sent exactly as signed. */
export function signedHeaders(
  secret: string,
  message: { id: string; body: string; at: Date },
): Record<string, string> {
  const timestamp = String(Math.floor(message.at.getTime() / 1000));
  const key = Buffer.from(secret.slice(PREFIX.length), "base64");
  const signature = createHmac("sha256", key)
    .update(`${message.id}.${timestamp}.${message.body}`)
    .digest("base64");
  return {
    "webhook-id": message.id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  };
}
