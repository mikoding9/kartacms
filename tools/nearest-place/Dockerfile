# Copy karta_tool.py into this folder first: ../karta_tool.py. Then: docker build -t nearest-place .
FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.4
RUN useradd --system --uid 10010 --no-create-home tool
WORKDIR /app
COPY karta_tool.py tool.py ./
ENV KARTA_TOOL_HOST=0.0.0.0 PYTHONUNBUFFERED=1
USER tool
CMD ["python3", "tool.py"]
