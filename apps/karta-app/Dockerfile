# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# karta-app image: the Hono server and the built admin SPA it serves.
# Build context: the repository root.
#   docker build -f apps/karta-app/Dockerfile -t kartacms/karta-app:local .
# The runtime keeps the repository layout under /app, because the server finds
# its migrations, basemap seed and starting styles relative to its own modules.

# Node from .node-version (multi-arch index digest: amd64 and arm64).
ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
# The worker's base image (apps/karta-worker/Dockerfile): build_pbf_glyphs is
# built and run on it, for the bundled fonts' glyphs only.
ARG GDAL_IMAGE=ghcr.io/osgeo/gdal:ubuntu-small-3.13.4@sha256:8e046b5a136714258d371e3b6b56a231832654ed05bf101a116d92db1effa1bf

# build_pbf_glyphs, built the way the worker image builds it (same base, Rust
# and tool versions). Only the glyphs it makes reach the runtime image.
FROM ${GDAL_IMAGE} AS glyph-tool-build
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config libsqlite3-dev zlib1g-dev \
 && rm -rf /var/lib/apt/lists/*
ARG RUSTUP_VERSION=1.29.4
ARG RUST_VERSION=1.100.1
ARG BUILD_PBF_GLYPHS_VERSION=1.5.1
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
# rustup-init itself, checked against its hash, not the script that fetches the
# newest one. The hashes: https://static.rust-lang.org/rustup/archive/<version>/<target>/rustup-init.sha256
RUN arch="$(uname -m)" \
 && case "$arch" in \
      x86_64) sha=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13 ;; \
      aarch64) sha=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125 ;; \
      *) echo "no rustup hash for $arch" >&2; exit 1 ;; \
    esac \
 && curl --proto '=https' --tlsv1.2 --retry 5 --retry-all-errors -sSfo /tmp/rustup-init \
      "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/$arch-unknown-linux-gnu/rustup-init" \
 && echo "$sha  /tmp/rustup-init" | sha256sum -c - \
 && chmod +x /tmp/rustup-init \
 && /tmp/rustup-init -y --profile minimal --default-toolchain "${RUST_VERSION}" \
 && cargo install --locked --root /opt/tools "build_pbf_glyphs@${BUILD_PBF_GLYPHS_VERSION}"

# The program alone: CI keeps this stage between runs, as the worker's map-tools.
FROM scratch AS glyph-tool
COPY --from=glyph-tool-build /opt/tools/bin/build_pbf_glyphs /

# The bundled fonts' glyphs (D-064): the TTFs pinned in deploy/fonts/fonts.json,
# downloaded and checked against their sha256, then built into
# /glyphs/<Font Name>/<start>-<end>.pbf.
FROM ${GDAL_IMAGE} AS glyphs
COPY --from=glyph-tool /build_pbf_glyphs /usr/local/bin/
COPY deploy/fonts/fonts.json deploy/fonts/build_glyphs.py /fonts/
RUN python3 -I /fonts/build_glyphs.py --cache /tmp/fonts --out /glyphs --download \
 && rm -rf /tmp/fonts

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
# Types generated from packages/schemas (rule 9), and the row-rule validator
# (D-084), which the server also runs: Node strips its types at runtime.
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
    pnpm install --frozen-lockfile --prod --ignore-scripts --filter @karta/server... --store-dir /pnpm/store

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
# The release version is read from the root package.json (D-110).
COPY --from=build /app/package.json /app/package.json
COPY --from=build /app/apps/karta-app/server/dist dist
COPY --from=build /app/apps/karta-app/server/migrations migrations
COPY --from=build /app/apps/karta-app/server/seed seed
# "Try it with sample data" (D-219): the file and its map.
COPY --from=build /app/apps/karta-app/server/sample sample
# What an AI agent reads to make maps (D-244).
COPY --from=build /app/apps/karta-app/server/guide guide
COPY --from=build /app/packages/schemas/styles /app/packages/schemas/styles
# @karta/job-types is a workspace link to this folder (see above).
COPY --from=build /app/packages/schemas/typescript/package.json /app/packages/schemas/typescript/package.json
COPY --from=build /app/packages/schemas/typescript/src /app/packages/schemas/typescript/src
# Its own dependency, zod, for a map's design (D-202).
COPY --from=prod-deps /app/packages/schemas/typescript/node_modules /app/packages/schemas/typescript/node_modules
COPY --from=build /app/apps/karta-app/web/dist /app/apps/karta-app/web/dist
# The bundled fonts' glyphs (KARTA_GLYPHS_DIR's default) and the fonts' licence.
COPY --from=glyphs /glyphs /app/apps/karta-app/server/glyphs
COPY deploy/fonts/OFL.txt /app/deploy/fonts/OFL.txt
USER karta
EXPOSE 3000
# Role-aware: tiles-only replicas have no /api, so they report on /pub/health.
# (A role-api replica answers /pub/* with the SPA, so /api/health is the honest check there.)
# The start period covers the wait for PostgreSQL (up to 120 s, D-144) and the
# migrations; the first passing check reports healthy at once.
HEALTHCHECK --interval=10s --timeout=5s --start-period=150s --retries=5 \
  CMD ["node", "-e", "const p=(process.env.KARTA_SERVER_ROLE||'').trim()==='tiles'?'/pub/health':'/api/health';fetch('http://127.0.0.1:'+(process.env.KARTA_PORT||3000)+p).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Exec form: node is PID 1 and receives SIGTERM, which main.ts handles gracefully.
CMD ["node", "dist/main.js"]
