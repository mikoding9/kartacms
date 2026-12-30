# karta_tool.py must be in this folder too. It is one folder up in Karta's repository, and the
# guide says how to get it: https://kartacms.com/docs/guides/write-a-custom-tool/
#   docker build -t nearest-place .
FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.4
RUN useradd --system --uid 10010 --no-create-home tool
WORKDIR /app
COPY karta_tool.py tool.py ./
ENV KARTA_TOOL_HOST=0.0.0.0 PYTHONUNBUFFERED=1
USER tool
CMD ["python3", "tool.py"]
