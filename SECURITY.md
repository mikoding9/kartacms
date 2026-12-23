# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**. Only the maintainer can see the report, and we can discuss and fix it there before anything is public.

Please include:
- what an attacker can do, and what they need first (an account, a role, an API key, network access);
- the steps or a request that shows it, against a version or commit you name;
- the configuration that matters (for example the server role, `KARTA_PROXY_ALLOW_PRIVATE`, or whether the layer is live, cached or published).

kartaCMS is maintained by one person. You can expect an acknowledgement within a week, and an assessment of the report soon after. Once a fix is released, the advisory credits you unless you prefer otherwise.

## Supported versions

kartaCMS is before 1.0.0. Only the latest release gets security fixes.

## What counts

Anything that breaks the guarantees kartaCMS makes, for example:
- reading a layer, map, feature or file that the caller's role, teams, token or key doesn't allow, including rows a row rule should hide;
- getting around sign-in, the session's origin check, tile-token signatures or expiry, or an API key's revocation;
- the remote-layer proxy reaching an internal, private or cloud metadata address that the operator didn't allow (D-094), or being steered by the client to a URL it didn't build;
- reading a stored proxy secret through the API, a style or a log;
- running code, or writing outside kartaCMS's own schemas, through an upload, a style, a sprite, a font or a raster;
- kartaCMS changing a user's own tables (it must never do that).

## What doesn't

- Problems that need the operator to have weakened a protection on purpose, such as listing a host in `KARTA_PROXY_ALLOW_PRIVATE` and then reaching it.
- Anything an admin can do: admins are trusted with the whole instance.
- Denial of service by sheer volume against a deployment without rate limiting in front of it (kartaCMS limits only sign-in, the auth endpoints and forgot password; D-121).
- Missing hardening headers without a demonstrated attack (there is no Content Security Policy yet; see `docs/architecture/05-deployment.md`).

Thank you for helping keep kartaCMS and its users safe.
