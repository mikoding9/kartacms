---
title: Email
description: "Let Karta send invite and password reset links by email."
---

Let Karta send invitations and password links. Email is optional. Without it, an admin copies each link and sends it themselves.

## Turn it on

Set both lines in `.env`, then run `docker compose up -d`:

```ini
KARTA_SMTP_URL=smtp://user:password@mail.example.org:587
KARTA_MAIL_FROM="Karta <karta@example.org>"
```

- `smtp://` uses encryption when the server offers it. `smtps://`, usually with port 465, uses it from the start.
- Write special characters in the user and password in their URL form. `@` becomes `%40`.
- Keep the quotes around the sender.

If you set only one of the two, Karta does not start and says so.

## Check it

`/api/health` then shows `"email":true`. Add a user with an address of your own: the panel says if the message went out.

## What changes

- Invitations and password links are sent by email. The admin still sees each link.
- The sign-in page gets **Forgot password?**. It gives the same answer for every address, so nobody can find out who has an account.

## Limits

- Karta sends these two kinds of message only.
- A message that cannot be sent is not tried again. Copy the link from the panel, or ask for a new one.
