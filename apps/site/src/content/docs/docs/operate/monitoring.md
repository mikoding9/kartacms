---
title: Monitoring
description: "Check that Karta is healthy, and collect its metrics with Prometheus."
---

Know that Karta is up, and see early when something is wrong.

## Is it up?

`GET /api/health` answers with the version and `"status":"ok"`. Point your uptime check at it.

The same answer has `storage`. Its `status` is `ok` when the storage key of `karta-app` may do what Karta needs. With `refused`, the list beside it names what is missing. See [Storage keys](/docs/operate/docker-compose/#storage-keys).

## Metrics

Karta reports numbers for [Prometheus](https://prometheus.io), once you set a token:

1. Set `KARTA_METRICS_TOKEN` in `.env` to a random text of at least 16 characters, and run `docker compose up -d`. Without it, Karta gives no numbers.
2. Try it:

   ```sh
   curl -H "Authorization: Bearer <token>" http://127.0.0.1:3000/api/metrics
   ```

3. Tell Prometheus to read **each replica** by its own address:

   ```yaml
   scrape_configs:
     - job_name: karta
       metrics_path: /api/metrics
       authorization:
         credentials_file: /etc/prometheus/karta-token   # the token, nothing else
       static_configs:
         - targets: ["karta-app:3000"]
   ```

The numbers name no layer, map, person or key. If you do not want the address open to the outside, refuse `/api/metrics` in your proxy.

The most useful ones:

| Metric | What it says |
|---|---|
| `karta_http_requests_total` | Requests answered, by kind and status |
| `karta_http_request_duration_seconds` | How long the answers took |
| `karta_tiles_total` | Tiles, by where they came from, and if the cache had them |
| `karta_db_pool_waiting` | Queries that wait for a database connection |
| `karta_jobs` | Jobs, by kind and state |
| `karta_schedules` | Layers that reload by themselves, and those that fail |
| `karta_background_last_round_timestamp_seconds` | When the background work last ran |
| `karta_storage_counted_bytes`, `karta_storage_limit_bytes` | What counts against the installation's storage limit, by kind, and the limit. Exact |
| `karta_database_size_bytes` | The size of the database, as PostgreSQL gives it. Exact |
| `karta_storage_objects_bytes` | What lies in the object storage, by kind, added up from Karta's records. An estimate: the bucket is not measured |

Jobs, schedules, webhooks and the storage figures are the same on every replica: use `max`, not `sum`. The storage figures are read once a minute.

## Alerts to start from

```yaml
groups:
  - name: karta
    rules:
      - alert: KartaDown
        expr: up{job="karta"} == 0
        for: 2m
      - alert: KartaErrors   # more than 5 % of the answers are server errors
        expr: |
          sum(rate(karta_http_requests_total{status=~"5.."}[5m]))
            / sum(rate(karta_http_requests_total[5m])) > 0.05
        for: 10m
      - alert: KartaDatabaseBusy   # requests wait for a connection
        expr: karta_db_pool_waiting > 0
        for: 5m
      - alert: KartaJobsNotStarting   # no worker
        expr: sum(max by (type) (karta_jobs{state="queued"})) > 0 and sum(max by (type) (karta_jobs{state="running"}) or vector(0)) == 0
        for: 15m
      - alert: KartaBackgroundStalled   # no replica with the role background
        expr: |
          time() - max(karta_background_last_round_timestamp_seconds) > 300
            or absent(karta_background_last_round_timestamp_seconds)
        for: 5m
      - alert: KartaScheduleStopped
        expr: max(karta_schedules{state="stopped"}) > 0
      - alert: KartaMetricsIncomplete   # the numbers behind the two alerts above are missing
        expr: karta_metrics_source_up == 0
        for: 10m
      - alert: KartaCatalogNotListening   # changes take up to KARTA_CATALOG_TTL_SECONDS to show
        expr: karta_catalog_listening == 0
        for: 10m
      - alert: KartaStorageNearlyFull   # over 90 % of KARTA_STORAGE_MAX_BYTES; at 100 % uploads are refused
        expr: |
          sum(max by (kind) (karta_storage_counted_bytes))
            / max(karta_storage_limit_bytes) > 0.9
        for: 15m
```

## "Background work has stopped"

Admins see this in the panel when schedules, webhooks and clean-up have not run for five minutes. Maps and sign-in still work. Check in this order:

1. **Does a replica do that work?** Look at `docker compose ps`. If `KARTA_SERVER_ROLE` is `api,tiles`, there must be a `karta-background`.
2. **What does it say?** Look at `docker compose logs karta-app`, or `karta-background`.
3. **Does PostgreSQL run?** Look at `docker compose ps postgres`. The job queue is in it.
4. **Is there a pooler in between?** `KARTA_LISTEN_DATABASE_URL` must reach PostgreSQL directly.

Nothing is lost. What was due runs once the work goes on.

## "The worker has stopped"

Admins see this when schedules still run, but there has been no `karta-worker` for five minutes. Uploads, map tiles and exports stay queued. Look at `docker compose ps karta-worker` and `docker compose logs karta-worker`. The jobs start by themselves once it is back.

## Look into the job queue

The Jobs page in the panel shows every job, with its progress and its error. The queue behind it is in the schema `workhorse` of the `karta` database. This shows how much waits (`ready`) and runs (`active`):

```sh
docker compose exec postgres psql -U postgres -d karta -c \
  'SELECT queue_name, state, count(*) FROM workhorse.task_runtime GROUP BY 1, 2 ORDER BY 1, 2'
```

Only look at these tables. Cancel and retry jobs on the Jobs page. The operations document has [more such queries](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md#look-into-the-job-queue).

**When PostgreSQL restarts,** no job is lost. One that is at work waits for it, or begins again, and Karta connects again by itself.
