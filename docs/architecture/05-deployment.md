# Deployment

## What version 1 ships

One Compose file with two profiles, `dev` and `prod` (D-035, D-040). No Helm chart.

## The Compose file

| Profile | Services | Published ports |
|---|---|---|
| None (always start) | PostgreSQL + PostGIS, RustFS, Hatchet Lite | Bound to an address taken from an env variable, `127.0.0.1` by default |
| `dev` | `karta-worker-dev`: built from the worker's dev target, source mounted, reloads on change | None |
| `prod` | `karta-app` and `karta-worker` from built images, Caddy | Only Caddy publishes 80 and 443 publicly |

- `karta-worker-dev` and `karta-worker` share their common configuration through a YAML anchor or `extends`, so they cannot drift.
- **Never start both profiles together**: two workers would pull from the same queue with different code.
- Localhost-only ports are harmless in production on a single machine, so each dependency has one definition.
- A PostgreSQL init script creates the database roles, the two databases and the PostGIS extension (see below).
- The PostgreSQL image is built in `deploy/postgres` from the official multi-arch `postgres` image plus the PostGIS package from the PostgreSQL apt repository, because `postgis/postgis` publishes amd64 images only.
- One-shot services: `rustfs-init` creates the bucket and sets its CORS rules (deployment-side, rule 5); in `dev`, `sample-data` loads Natural Earth tables into a `sample` schema and grants kartaCMS's roles read access, as a database owner would.
- Hatchet Lite generates its own keys on first start. The worker's API token is created once with `deploy/hatchet/create-token.sh`, which writes it to `.env`.

## Option A: one machine, Docker Compose (production)

The `prod` profile. Six containers:

| Container | Notes |
|---|---|
| Caddy | TLS with automatic certificates. Two hostnames: one for the app, one for storage. The only ports published beyond localhost (80, 443). |
| `karta-app` | SPA, API and tiles in one process |
| `karta-worker` | Built image |
| Hatchet Lite | |
| PostgreSQL + PostGIS | Two databases: `karta` (schemas `karta` and `karta_data`) and `hatchet`, each with its own roles. Volume. |
| RustFS | Volume. Reached by browsers through Caddy. |

Browsers must reach object storage as well as `karta-app`, because public files and signed URLs are read straight from storage.

## Local development

Plain HTTP on localhost.

| What you start | What runs | Use |
|---|---|---|
| `dev` profile | The dependencies and `karta-worker-dev` | Daily development. The `karta-app` dev servers (Hono and Vite) run on the host, and Vite's dev proxy forwards `/api`, `/ogc` and `/pub`. |
| `prod` profile with a localhost env file | The dependencies, the built `karta-app` and `karta-worker`, and Caddy serving `http://app.localhost` and `http://storage.localhost` | A production-like check before a release. The two public-URL settings point at those two addresses. |

Details:

- Published ports bind to `127.0.0.1` by default; Docker's published ports bypass host firewalls.
- The worker runs in its container in development too, so GDAL and tippecanoe never need installing on the host.
- In development the browser reaches RustFS directly on its own port. Do not put storage behind Vite's proxy: a signed URL includes the host in its signature.
- Development and production differ in the env file (the two public URLs and the bind address) and in which profile runs.
- Images must run on arm64 (Apple Silicon) as well as amd64.

## Database roles

kartaCMS never needs superuser at runtime (D-047).

| Role | Used by | Rights |
|---|---|---|
| `karta_owner` | The migration step only | CREATE on the `karta` database; owns the `karta` and `karta_data` schemas; runs migrations |
| `karta_app` | `karta-app` | Read/write on tables in `karta`, no DDL, SELECT on registered user tables |
| `karta_worker` | `karta-worker` | Read/write on `jobs`, `builds`, `exports`, `tile_cache`; INSERT and UPDATE on `layers`, `styles`, `uploads`; SELECT on registered user tables; DDL only in `karta_data` (D-049) |
| `hatchet` | Hatchet Lite | Its own database; no access to `karta` |

- kartaCMS takes a database URL for the app, and optional separate URLs for migrations and for the worker, which default to the first.
- The Compose setup creates and uses the separate roles. Someone who brings one PostgreSQL URL can run everything on it, provided that role may create the `karta` and `karta_data` schemas.
- Settings and grants follow one code path whichever setup is used (D-050):
  - `statement_timeout` is set on each connection from configuration, never with `ALTER ROLE`;
  - grants to the named roles in migrations run only if the role exists;
  - the worker grants SELECT on each table it creates in `karta_data` to `karta_app` if that role exists, and the Compose init script also sets `ALTER DEFAULT PRIVILEGES` for the same effect.
- PostGIS must already be enabled. On a database someone else manages, `karta-app` checks for it at start and fails with a clear message.
- The database owner grants USAGE and SELECT on user schemas and tables to `karta_app` and `karta_worker`. kartaCMS cannot grant itself access.
- If the app's database URL points at a transaction-mode pooler, the catalog cache's LISTEN connection must still reach PostgreSQL directly.

## Option B: Kubernetes (a sketch, not shipped)

- An ingress in front of `karta-app`, one deployment with two or more stateless replicas, role flag left at its default.
- `karta-worker` as a deployment scaled by queue length.
- Hatchet Lite, or the full Hatchet chart for high throughput.
- PostgreSQL and object storage outside the cluster as managed services, or an operator and RustFS in the cluster.

## Diagram: the prod profile on one machine

```mermaid
flowchart TB
  browser["Browsers and map clients"]
  subgraph machine["One machine, Docker Compose"]
    subgraph prod["prod profile"]
      caddy["Caddy<br/>TLS, two hostnames"]
      app["karta-app"]
      worker["karta-worker"]
    end
    subgraph always["no profile: always started, ports on 127.0.0.1"]
      hatchet[["Hatchet Lite"]]
      pg[("PostgreSQL + PostGIS<br/>databases: karta, hatchet")]
      rustfs[("RustFS")]
    end
  end
  browser -->|"HTTPS"| caddy
  caddy -->|"app hostname"| app
  caddy -->|"storage hostname"| rustfs
  app -->|"as karta_app"| pg
  app --> rustfs
  app --> hatchet
  worker --> hatchet
  worker -->|"as karta_worker"| pg
  worker --> rustfs
  hatchet -->|"as hatchet"| pg
```

## Diagram: the dev profile

```mermaid
flowchart TB
  browser["Browser on the host"]
  subgraph host["Host"]
    vite["Vite dev server<br/>proxies /api, /ogc and /pub"]
    hono["Hono dev server"]
  end
  subgraph compose["Docker Compose"]
    workerdev["karta-worker-dev<br/>source mounted, reloads"]
    hatchet[["Hatchet Lite"]]
    pg[("PostgreSQL + PostGIS")]
    rustfs[("RustFS")]
  end
  browser --> vite
  vite -->|"/api, /ogc, /pub"| hono
  browser -->|"directly, own port"| rustfs
  hono -->|"127.0.0.1"| pg
  hono -->|"127.0.0.1"| rustfs
  hono -->|"127.0.0.1"| hatchet
  workerdev --> hatchet
  workerdev --> pg
  workerdev --> rustfs
  hatchet --> pg
```
