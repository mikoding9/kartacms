# syntax=docker/dockerfile:1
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
ARG TIPPECANOE_VERSION=2.79.0
RUN git clone --depth 1 --branch "${TIPPECANOE_VERSION}" https://github.com/felt/tippecanoe.git /src \
 && make -C /src -j"$(nproc)" \
 && make -C /src install PREFIX=/opt/tools

FROM build-base AS rust-tools
ARG RUST_VERSION=1.100.1
ARG SPREET_VERSION=0.14.0
ARG BUILD_PBF_GLYPHS_VERSION=1.5.1
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain "${RUST_VERSION}" \
 && cargo install --locked --root /opt/tools "spreet@${SPREET_VERSION}" \
 && cargo install --locked --root /opt/tools "build_pbf_glyphs@${BUILD_PBF_GLYPHS_VERSION}"

FROM ${GDAL_IMAGE} AS runtime-base
COPY --from=tippecanoe /opt/tools/bin/ /usr/local/bin/
COPY --from=rust-tools /opt/tools/bin/spreet /opt/tools/bin/build_pbf_glyphs /usr/local/bin/
COPY --from=uv /uv /usr/local/bin/uv
# The image's own Python (3.14) runs the worker; uv never downloads one.
ENV UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON=/usr/bin/python3 \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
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
RUN uv sync --locked --package karta-worker --no-install-workspace
COPY apps/karta-worker/src apps/karta-worker/src
COPY packages/schemas/python/src packages/schemas/python/src
# Editable install: Compose mounts the source over these directories.
RUN uv sync --locked --package karta-worker
USER karta
CMD ["watchfiles", "--filter", "python", "python -m karta_worker", "/app/apps/karta-worker/src", "/app/packages/schemas/python/src"]

FROM runtime-base AS prod
RUN uv sync --locked --package karta-worker --no-dev --no-install-workspace
COPY apps/karta-worker/src apps/karta-worker/src
COPY packages/schemas/python/src packages/schemas/python/src
RUN uv sync --locked --package karta-worker --no-dev --no-editable
USER karta
CMD ["python", "-m", "karta_worker"]
