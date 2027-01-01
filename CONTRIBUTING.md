# Contributing to kartaCMS

Thank you for helping. This page says how to get a change in. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Small fixes** (a bug, a typo, a missing test): open a pull request.
- **Anything bigger** (a feature, a new dependency, a change of behaviour or of the API): open an issue first and describe what you want to change and why. kartaCMS was designed before it was written, and the reasons are recorded; agreeing on the approach first saves you work.
- **Security problems**: don't open an issue. See [`SECURITY.md`](SECURITY.md).

## The Contributor License Agreement

Contributions need a signed [Contributor License Agreement](CLA.md). You keep the copyright in your work; the CLA gives the maintainer a licence to use it, and commits the project to keeping it available under an open-source licence.

You sign it once, on your first pull request: the CLA bot comments with a link to the agreement, and you sign by replying with the sentence it asks for. The pull request can't be merged before that. If you contribute on behalf of a company, read section 10 of the CLA first.

## Setting up

Follow **Development** in the [`README`](README.md). You need Docker, Node (the version in `.node-version`) with pnpm, and uv.

## How the project works

- **[`AGENTS.md`](AGENTS.md)** lists the stack, the commands and the **rules that must hold** (never alter a user's tables, no extra database round trip per tile request, permissions become SQL, every cache key includes the layer revision, and so on). They apply to people as much as to coding agents.
- **[`docs/architecture/`](docs/architecture/README.md)** describes how the parts fit together. Read the relevant page before a structural change.
- **[`docs/decisions/decision-log.md`](docs/decisions/decision-log.md)** records each decision and its reason. To reverse or change one, say so in the pull request and add a new decision that refines it; don't edit the old one away.

## Making a change

- **Keep a pull request to one change.** Several small pull requests are easier to review than one large one.
- **Tests:** add or update tests with the change. Server integration tests run against PostgreSQL when `KARTA_TEST_ADMIN_DATABASE_URL` is set (it is in `.env.dev.example`).
- **The API:** every `/api` and `/pub` route has an OpenAPI description next to its handler. A new or changed route needs its description, its error codes (following the rules in [`docs/architecture/02-karta-app.md`](docs/architecture/02-karta-app.md#errors-and-shapes-d-111)) and `pnpm openapi`, which rewrites the committed documents in `apps/karta-app/server/openapi/` and the admin panel's types of the answers. Their diff shows the change to reviewers. `pnpm api:guard` says whether it breaks the [API promise](docs/api-stability.md).
- **Job payloads** are JSON Schemas in `packages/schemas/jobs`. After changing one, run `pnpm codegen`; never edit the generated files.
- **Docs:** update the architecture page your change affects, and add a line under *Unreleased* in [`CHANGELOG.md`](CHANGELOG.md) for anything a user or operator would notice.
- **Before you push**, run what CI runs:

  ```sh
  pnpm lint && pnpm typecheck && pnpm test && pnpm build
  uv run ruff check . && uv run ruff format --check . && uv run pytest
  pnpm codegen:check
  ```

  CI leaves out the jobs a pull request can't affect (`scripts/ci-scope.py`), and runs everything on `main`.

## Commits and pull requests

- Write commit messages as a short summary line, then a body that says what changed and why.
- Describe in the pull request what you changed, why, and how you tested it, including anything you checked by hand.
- If you used AI tools, you remain responsible for the contribution (CLA section 6). Review what they produce as you would your own code.

## Licence

The server is AGPL-3.0; client SDKs, the JSON Schemas, the types generated from them and the custom tools in `tools/` are MIT; the website's text is CC BY 4.0 and its code examples are MIT. Your contribution is licensed to the project under the [CLA](CLA.md) and released under the licence of the part it changes.
