# Webhooks

A webhook tells another system when something changes in Karta: it sends a signed `POST` to an address you choose. Admins set them up in **Integrations › Webhooks**. The server needs `KARTA_SECRETS_KEY`, which encrypts the signing secrets.

## Events

| Event | When |
|---|---|
| `layer.created`, `layer.deleted` | A layer is added or deleted. |
| `layer.updated` | Its title, description, visibility, fields, styles, zoom range or other settings change, or a photo or PDF on one of its features appears or is deleted. |
| `layer.data_changed` | Its data changes: a replaced file, a refresh, a feature edit, or a rebuilt published file. |
| `map.created`, `map.updated`, `map.deleted` | A map is added, saved or deleted. Deleting a layer also updates the maps it is on. |
| `job.failed` | A job fails, such as an upload, a build or an export. |

A webhook can be for chosen layers only. That limits the layer events, and failed jobs to those layers' jobs. Map events come for every map.

`layer.data_changed` is sent a minute after the first change, and more changes in that minute are the same message. A published layer sends it twice when its data changes: when the data is there, and when the new file is built.

Changes that are made to a registered table outside Karta are not seen. Refresh the layer, or set a schedule for it, and they are.

## The message

```http
POST /karta HTTP/1.1
Content-Type: application/json
webhook-id: 0d2a5c1e-6f0b-4a57-9c1d-3c5c0f0a7b11
webhook-timestamp: 1798099200
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=

{"data":{"id":"6b1f…","slug":"roads","title":"Roads","visibility":"public"},"type":"layer.data_changed","timestamp":"2026-12-24T08:00:00.000Z"}
```

- `data` for a layer or a map is its `id`, `slug`, `title` and `visibility`, as they were then.
- `data` for `job.failed` is the job's `id`, its `type`, and its `layer` (as above) or null. The reason is in Karta, on the job's page.
- A test has type `test`.
- There are never rows, addresses, secrets or people in a message. Ask the [API](automation.md) for more. The title of a private layer or map is in it, so choose an address you trust, over https.

Messages can come in another order than the changes, and sometimes twice. Use `timestamp` for the order, and `webhook-id`, which is the same each time one message is sent, to skip what you have seen.

## Check the signature

Anyone can send to your address, so check that a message is from Karta. It is signed as [Standard Webhooks](https://www.standardwebhooks.com) says, which has libraries for many languages. Without one, use the body exactly as it came, before you parse it.

Node:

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

Python (`headers` with lower-case names, `body` as bytes):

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

The secret is shown once, when the webhook is made. A new secret replaces the old one at once.

## Answers and retries

- Answer with any `2xx` status within 10 seconds, and do the work after that. The answer's body is not read.
- Any other answer is a failure, a redirect too. Karta tries again after about 5 seconds, 5 minutes, 30 minutes, 2, 5 and 10 hours, then marks the delivery failed.
- `410 Gone` turns the webhook off at once.
- A webhook for which nothing has worked for 5 days is turned off when a delivery is given up. Admins see it in the bell and in the audit log, and can turn it on again.
- While a webhook is off, nothing is recorded for it, and what was waiting is marked failed.
- Deliveries are listed for 30 days with their status. Each can be sent again, with the same `webhook-id`.
- A test is tried once.

## When the person who set it up leaves

A webhook belongs to Karta, not to the admin who set it up. It keeps sending when that person loses the admin role, is disabled or is deleted. Karta then lists the webhooks they set up that are on, and you can turn them off in the same step (D-224).

**Integrations › Webhooks** shows who set up each webhook. It marks one whose person is no longer an active admin or was deleted, also when single sign-on or the command line changed that. Look at its address: does the message still go to the right place? If the person knew the signing secret, make a new one.

## Private addresses

As for remote layers, Karta doesn't send to private or internal addresses. If your receiver is on an internal network, the operator allows its host with `KARTA_PROXY_ALLOW_PRIVATE`.
