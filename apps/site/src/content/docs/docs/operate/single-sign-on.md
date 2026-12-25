---
title: Single sign-on
description: "Let people sign in with one OpenID Connect provider."
---

Let people sign in with an account they already have. Karta works with one provider at a time, beside email and password, which always stay.

## Three kinds of provider

| `KARTA_SSO_TYPE` | For |
|---|---|
| `oidc` | OpenID Connect: Keycloak, Entra ID, Google Workspace, Authentik and others |
| `github` | GitHub.com |
| `oauth2` | Another provider that speaks plain OAuth 2.0 |

If your provider offers OpenID Connect, use `oidc`. It checks more.

## Set it up

1. Register Karta at your provider. The redirect address is your Karta address, then `/api/auth/callback/` and the type. For example:

   ```text
   https://maps.example.org/api/auth/callback/oidc
   ```

2. Copy the client id and the client secret into `.env`:

   ```ini
   KARTA_SSO_TYPE=oidc
   KARTA_SSO_ISSUER=https://login.example.org/realms/main
   KARTA_SSO_CLIENT_ID=karta
   KARTA_SSO_CLIENT_SECRET=…
   KARTA_SSO_NAME=Keycloak
   ```

3. Run `docker compose up -d`. The sign-in page now has a button "Sign in with Keycloak".

For **GitHub**, make an OAuth app there. You need only the type, the id and the secret.

For **`oauth2`**, there is no issuer. Give three addresses instead, over HTTPS: `KARTA_SSO_AUTHORIZE_URL`, `KARTA_SSO_TOKEN_URL` and `KARTA_SSO_PROFILE_URL`. If the profile uses other names for the id, the email and the name, set `KARTA_SSO_FIELD_ID`, `KARTA_SSO_FIELD_EMAIL`, `KARTA_SSO_FIELD_EMAIL_VERIFIED` and `KARTA_SSO_FIELD_NAME`. The id must never change and never be given to someone else, so do not use a user name.

## Who can sign in

By default, only people an admin has added. At the first sign-in, Karta finds them by their email address. The provider must say that the address is verified.

Entra ID does not say so. `KARTA_SSO_TRUST_EMAIL=true` accepts its addresses anyway.

:::caution
Trust addresses only from a provider where people cannot enter any address they like. Otherwise someone could sign in as somebody else.
:::

### Make accounts by themselves

| Setting | What it does |
|---|---|
| `KARTA_SSO_CREATE_USERS=true` | Someone new gets an account at the first sign-in |
| `KARTA_SSO_DEFAULT_ROLE` | Their role: `viewer`, `editor` or `publisher`. Never admin |
| `KARTA_SSO_NEW_USER_TEAM=personal` | Each of them also gets a team of their own, so a publisher can upload at once |
| `KARTA_SSO_NEW_USER_TEAM_PUBLIC=true` | That team may make its layers and maps public |
| `KARTA_PERSONAL_MAP_NOTE` | A line under the public maps of these people, for example "Made by a visitor". Their own CSS can't hide it |

People can then show their maps to anyone with the link. The [public catalogue](/docs/guides/public-catalogue/) lists them only when an admin does.

With GitHub, this lets in **everyone who has a GitHub account**.

## Roles and teams from your groups

Karta can take the role and the teams from the groups at your provider. It reads them at every sign-in. This does not work with GitHub.

```ini
KARTA_SSO_ROLE_CLAIM=groups
KARTA_SSO_ROLE_MAP={"gis-admins":"admin","gis-team":"editor"}
KARTA_SSO_TEAM_MAP={"forestry":"Forestry","roads":"Roads and bridges"}
```

- For the role, the first match counts. Someone without a match gets the default role, or cannot sign in if there is none.
- For the teams, every match counts. Make the teams in Karta first. Karta changes only membership of the teams you name here.

## When someone leaves

Disable them in Karta too. If you remove them only at the provider, their open session and their API keys keep working.

## Limits

- One provider at a time.
- Signing out of Karta does not sign out of the provider.
- A change of groups counts at the next sign-in.
