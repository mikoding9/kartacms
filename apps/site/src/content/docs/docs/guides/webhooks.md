---
title: Webhooks
description: "Tell another system when a layer or map changes, or when a job fails."
---

Let Karta tell another system when something changes. Karta sends a signed message to an address of yours. Admins set this up under **Integrations**, in **Webhooks**. The server needs [`KARTA_SECRETS_KEY`](/docs/operate/settings/#secrets). A new installation has it. One from before 1.0 may not.

## Add one

1. Choose **New webhook**. Enter the address, and choose the events. It can be for all layers or for some.
2. Copy the signing secret now. Karta shows it only once.
3. Choose **Send a test**, and look at the answer in the list of deliveries.

## Events

| Event | When |
|---|---|
| `layer.created`, `layer.deleted` | A layer is added or deleted. |
| `layer.updated` | Its title, description, visibility, fields, styles, zoom range or other settings change, or a photo or PDF on one of its features appears or is deleted. |
| `layer.data_changed` | Its data changes: a replaced file, a refresh, a feature edit, or a rebuilt published file. |
| `map.created`, `map.updated`, `map.deleted` | A map is added, saved or deleted. Deleting a layer also updates the maps it is on. |
| `job.failed` | A job fails, such as an upload, a build or an export. |

- Many changes to a layer's data within a minute give one message.
- A published layer sends `layer.data_changed` twice: when the data is there, and when the new file is built.
- Karta does not see changes that other programs make to a registered table, until the layer is refreshed.

## The message

```http
POST /karta HTTP/1.1
Content-Type: application/json
webhook-id: 0d2a5c1e-6f0b-4a57-9c1d-3c5c0f0a7b11
webhook-timestamp: 1798099200
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=

{"data":{"id":"6b1f…","slug":"roads","title":"Roads","visibility":"public"},"type":"layer.data_changed","timestamp":"2026-12-24T08:00:00.000Z"}
```

It says what changed, not the new data. Ask the [API](/docs/reference/admin-api/) for that. The title of a private layer can be in the message, so use an address you trust, over HTTPS.

Messages can arrive in another order, and sometimes twice. `webhook-id` stays the same when a message is sent again, so you can skip what you have seen.

## Check the signature

Anyone can send to your address. Check that a message comes from Karta, with the body exactly as it arrived. The signature follows [Standard Webhooks](https://www.standardwebhooks.com), which has libraries for many languages. Without a library, in Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function isFromKarta(secret, headers, body) {
  const id = headers["webhook-id"];
  const time = headers["webhook-timestamp"];
  // Not older than five minutes, so that nobody can send an old one again.
  if (!id || !(Math.abs(Date.now() / 1000 - Number(time)) < 300)) return false;
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${time}.${body}`).digest();
  return (headers["webhook-signature"] ?? "").split(" ").some((part) => {
    const [version, value = ""] = part.split(",");
    const given = Buffer.from(value, "base64");
    return version === "v1" && given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

In Python, with header names in lower case and the body as bytes:

```python
import base64, hashlib, hmac, time


def is_from_karta(secret, headers, body):
    msg_id = headers.get("webhook-id", "")
    sent_at = headers.get("webhook-timestamp", "")
    # Not older than five minutes, so that nobody can send an old one again.
    if not sent_at.isdigit() or abs(time.time() - int(sent_at)) > 300:
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"))
    signed = f"{msg_id}.{sent_at}.".encode() + body
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    given = headers.get("webhook-signature", "").split(" ")
    return any(hmac.compare_digest(expected.encode(), one.encode()) for one in given)
```

## Answer quickly

- Answer with any `2xx` status within 10 seconds, and do the work afterwards.
- Anything else counts as a failure, also a redirect. Karta tries again after about 5 seconds, 5 minutes, 30 minutes, 2 hours, 5 hours and 10 hours.
- `410 Gone` turns the webhook off at once.
- When nothing has worked for 5 days, Karta turns the webhook off and tells the admins.
- Deliveries are listed for 30 days, and you can send each one again.

## When the person who set it up leaves

A webhook belongs to Karta, not to the admin who set it up. It keeps sending when that person loses the admin role, is disabled or is deleted. Karta then lists the webhooks they set up that are on, and you can turn them off in the same step.

The list of webhooks shows who set up each one. It marks a webhook whose person is no longer an active admin or was deleted. Check that its address is still right. If the person knew the signing secret, make a new one.

## Private addresses

Karta does not send to private addresses, unless the operator [allows the host](/docs/operate/settings/#outbound-requests).
