# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# karta-worker image (D-021): the GDAL image plus tippecanoe, spreet and
# build_pbf_glyphs, and the Python worker. Build context: the repository root.
# Targets: `dev` (source mounted by Compose, reloads on change) and `prod`.

ARG GDAL_IMAGE=ghcr.io/osgeo/gdal:ubuntu-small-3.13.4@sha256:8e046b5a136714258d371e3b6b56a231832654ed05bf101a116d92db1effa1bf
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f

FROM ${UV_IMAGE} AS uv

# Tools are compiled on the GDAL image itself, so they link against the same
# system libraries they run with.
FROM ${GDAL_IMAGE} AS build-base
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config libsqlite3-dev zlib1g-dev \
 && rm -rf /var/lib/apt/lists/*

FROM build-base AS tippecanoe
# The commit of 2.79.0: a tag can be moved.
ARG TIPPECANOE_COMMIT=68ab8dcc229f95b8b25877697d5e8d66783af503
# GitHub answers 403 now and then, so it tries for about four minutes.
RUN set -e; \
    git init -q /src; \
    for pause in 10 30 60 120 stop; do \
      git -C /src fetch --depth 1 https://github.com/felt/tippecanoe.git "${TIPPECANOE_COMMIT}" && break; \
      [ "$pause" != stop ]; \
      echo "GitHub gave no source, trying again in $pause s" >&2; \
      sleep "$pause"; \
    done; \
    git -C /src checkout -q FETCH_HEAD; \
    make -C /src -j"$(nproc)"; \
    make -C /src install PREFIX=/opt/tools
# Without its debug symbols: 62 of 65 MB.
RUN strip /opt/tools/bin/*

FROM build-base AS rust-tools
ARG RUSTUP_VERSION=1.29.4
ARG RUST_VERSION=1.100.1
ARG SPREET_VERSION=0.14.0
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
 && cargo install --locked --root /opt/tools "spreet@${SPREET_VERSION}" \
 && cargo install --locked --root /opt/tools "build_pbf_glyphs@${BUILD_PBF_GLYPHS_VERSION}"

# The three programs alone. CI keeps this stage between runs, and gives it to the
# build in place of the stages above (.github/actions/build-images).
FROM scratch AS map-tools
COPY --from=tippecanoe /opt/tools/bin/ /
COPY --from=rust-tools /opt/tools/bin/spreet /opt/tools/bin/build_pbf_glyphs /

FROM ${GDAL_IMAGE} AS runtime-base
# Ubuntu's security updates since the GDAL image was built, which is rare
# (D-222). pebble is a service manager of the Ubuntu image that nothing uses.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* /usr/bin/pebble
COPY --from=map-tools / /usr/local/bin/
# The image's own Python (3.14) runs the worker; uv never downloads one.
ENV UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON=/usr/bin/python3 \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_NO_CACHE=1 \
    PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1
RUN useradd --system --uid 10010 --create-home karta
WORKDIR /app
# Workspace metadata first, so dependency layers are cached across code changes.
COPY pyproject.toml uv.lock .python-version ./
COPY apps/karta-worker/pyproject.toml apps/karta-worker/
COPY packages/schemas/python/pyproject.toml packages/schemas/python/
# The starting styles (D-049): data files the ingest task passes to
# karta.register_layer, the same files karta-app reads.
COPY packages/schemas/styles packages/schemas/styles
ENV KARTA_STYLES_DIR=/app/packages/schemas/styles
# The bundled fonts' names (D-064): glyph_build refuses uploaded fonts named
# like one of them. Only the list; the fonts are in the karta-app image.
COPY deploy/fonts/fonts.json deploy/fonts/fonts.json
ENV KARTA_FONTS_FILE=/app/deploy/fonts/fonts.json

FROM runtime-base AS dev
COPY --from=uv /uv /usr/local/bin/uv
RUN uv sync --locked --package karta-worker --no-install-workspace
COPY apps/karta-worker/src apps/karta-worker/src
COPY packages/schemas/python/src packages/schemas/python/src
# Editable install: Compose mounts the source over these directories.
RUN uv sync --locked --package karta-worker
USER karta
CMD ["watchfiles", "--filter", "python", "python -m karta_worker", "/app/apps/karta-worker/src", "/app/packages/schemas/python/src"]

FROM runtime-base AS prod
# uv is there for these two steps only, not in the image.
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv \
    uv sync --locked --package karta-worker --no-dev --no-install-workspace
COPY apps/karta-worker/src apps/karta-worker/src
COPY packages/schemas/python/src packages/schemas/python/src
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv \
    uv sync --locked --package karta-worker --no-dev --no-editable
USER karta
CMD ["python", "-m", "karta_worker"]
