# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The available-land tool (experimental). GDAL and NumPy are all it needs, and both are in
# the GDAL image, the same one karta-worker is built on. From the repository root:
#   docker build -f tools/available-land/Dockerfile -t karta-tool-available-land tools
ARG GDAL_IMAGE=ghcr.io/osgeo/gdal:ubuntu-small-3.13.4@sha256:8e046b5a136714258d371e3b6b56a231832654ed05bf101a116d92db1effa1bf
FROM ${GDAL_IMAGE}
# As in the worker's image (D-222): security updates since the GDAL image was built, and
# without the service manager of the Ubuntu image.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* /usr/bin/pebble
RUN useradd --system --uid 10010 --no-create-home karta
WORKDIR /app
COPY LICENSE karta_tool.py available-land/tool.py ./
ENV KARTA_TOOL_HOST=0.0.0.0 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
USER karta
EXPOSE 8080
CMD ["python3", "tool.py"]
