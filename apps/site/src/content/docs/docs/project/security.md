---
title: Security
description: How to report a security problem in Karta.
---

How to report a security problem in Karta.

**Do not open a public issue.** Report it privately on GitHub: open the [repository](https://github.com/mikoding9/kartacms)'s **Security** tab and choose **Report a vulnerability**. Only the maintainer can see the report.

Say what an attacker can do, what they need first, and which version you tested. Karta is maintained by one person. You can expect a first answer within a week.

## What counts

Anything that breaks a promise Karta makes. For example:

- Reading a layer, map or file that you should not be able to, including rows that a row rule hides.
- Getting around sign-in, or using an API key after it was revoked.
- Making the proxy for remote layers reach an internal address that the operator did not allow.
- Running code through an uploaded file.
- Karta changing a table that you registered, when its owner and an admin did not both allow it.

Admins are trusted with everything in an installation, so something only an admin can do does not count.

## Which versions get fixes

Only the latest release gets security fixes.

The [security policy](https://github.com/mikoding9/kartacms/blob/release/SECURITY.md) in the product repository has the full text.
