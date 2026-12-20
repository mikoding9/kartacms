# PostgreSQL + PostGIS for the Compose setup.
# Built from the official multi-arch postgres image, because postgis/postgis
# publishes amd64 only and development runs on arm64 too.
ARG POSTGRES_IMAGE=postgres:18.7-trixie@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579
FROM ${POSTGRES_IMAGE}

# The exact package version is pinned; if the PostgreSQL apt repository drops
# it, the build fails loudly and the pin is updated on purpose.
ARG POSTGIS_PACKAGE_VERSION=3.7.0+dfsg-3.pgdg13+1
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      "postgresql-${PG_MAJOR}-postgis-3=${POSTGIS_PACKAGE_VERSION}" \
      "postgresql-${PG_MAJOR}-postgis-3-scripts=${POSTGIS_PACKAGE_VERSION}" \
 && rm -rf /var/lib/apt/lists/*
