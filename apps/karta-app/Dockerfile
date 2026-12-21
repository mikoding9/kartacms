# syntax=docker/dockerfile:1
# karta-app image: the Hono server and the built admin SPA it serves.
# Build context: the repository root.
#   docker build -f apps/karta-app/Dockerfile -t kartacms/karta-app:local .
# The runtime keeps the repository layout under /app, because the server finds
# its migrations, basemap seed and starting styles relative to its own modules.

# Node from .node-version (multi-arch index digest: amd64 and arm64).
ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

# pnpm and the workspace manifests: shared by the build and prod-deps stages.
FROM ${NODE_IMAGE} AS pnpm-base
# The version in the root package.json's packageManager. Node 25+ no longer
# ships corepack, so pnpm comes from npm, in the build stages only.
ARG PNPM_VERSION=11.20.0
RUN npm install --global --no-fund --no-audit "pnpm@${PNPM_VERSION}"
ENV CI=true
WORKDIR /app
# Manifests first, so dependency layers are cached across code changes.
# .pnpmfile.cjs: the install hook the lockfile was resolved with (its checksum
# is in the lockfile, so a frozen install refuses to run without it).
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.cjs ./
COPY apps/karta-app/server/package.json apps/karta-app/server/
COPY apps/karta-app/web/package.json apps/karta-app/web/
COPY packages/schemas/typescript/package.json packages/schemas/typescript/

# Compiles the server (tsc) and the admin SPA (vite).
FROM pnpm-base AS build
RUN --mount=type=cache,id=karta-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY tsconfig.base.json ./
COPY apps/karta-app/server apps/karta-app/server
COPY apps/karta-app/web apps/karta-app/web
COPY packages/schemas/styles packages/schemas/styles
# Job payload types generated from packages/schemas/jobs (rule 9); type-only, so
# they are needed to compile, not at runtime.
COPY packages/schemas/typescript/src packages/schemas/typescript/src
RUN pnpm --filter @karta/server build \
 && pnpm --filter @karta/web build

# The server's production dependencies only, from the frozen lockfile. They land
# in /app/node_modules/.pnpm with relative links from the server's node_modules,
# so both directories are copied. (`pnpm deploy` is not used: pnpm 10+ needs
# injected workspace packages for it, and --legacy re-resolves without the lockfile.)
# Install scripts are skipped: no runtime dependency needs one.
FROM pnpm-base AS prod-deps
RUN --mount=type=cache,id=karta-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --ignore-scripts --filter @karta/server --store-dir /pnpm/store

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="karta-app" \
      org.opencontainers.image.description="kartaCMS server and admin SPA" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# No package manager is needed at runtime; drop the ones the Node image ships.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
 && useradd --system --uid 10010 --create-home karta
ENV NODE_ENV=production \
    KARTA_HOST=0.0.0.0 \
    KARTA_PORT=3000 \
    KARTA_WEB_DIST=/app/apps/karta-app/web/dist
WORKDIR /app/apps/karta-app/server
# Read-only for the karta user: everything stays owned by root.
COPY --from=prod-deps /app/node_modules /app/node_modules
COPY --from=prod-deps /app/apps/karta-app/server/node_modules node_modules
COPY --from=build /app/apps/karta-app/server/package.json ./
COPY --from=build /app/apps/karta-app/server/dist dist
COPY --from=build /app/apps/karta-app/server/migrations migrations
COPY --from=build /app/apps/karta-app/server/seed seed
COPY --from=build /app/packages/schemas/styles /app/packages/schemas/styles
COPY --from=build /app/apps/karta-app/web/dist /app/apps/karta-app/web/dist
USER karta
EXPOSE 3000
# Role-aware: tiles-only replicas have no /api, so they report on /pub/health.
# (A role-api replica answers /pub/* with the SPA, so /api/health is the honest check there.)
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD ["node", "-e", "const p=process.env.KARTA_SERVER_ROLE==='tiles'?'/pub/health':'/api/health';fetch('http://127.0.0.1:'+(process.env.KARTA_PORT||3000)+p).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Exec form: node is PID 1 and receives SIGTERM, which main.ts handles gracefully.
CMD ["node", "dist/main.js"]
