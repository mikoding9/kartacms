# kartaCMS architecture

These documents follow the [C4 model](https://c4model.com/introduction): system context, containers, then components. They mirror the design whiteboard at https://claude.ai/artifact/9agEfcj6T54hV9kuagpiZn, which is the visual reference.

| Document | What it covers |
|---|---|
| [01-overview.md](01-overview.md) | System context, containers, version 1 scope |
| [02-karta-app.md](02-karta-app.md) | Components inside `karta-app` |
| [03-karta-worker.md](03-karta-worker.md) | Components inside `karta-worker` |
| [04-tile-request-flow.md](04-tile-request-flow.md) | What happens for one tile, by layer mode |
| [05-deployment.md](05-deployment.md) | Compose blocks and presets, production, split setups, local development, database roles |
| [06-data-model.md](06-data-model.md) | The `karta` and `karta_data` schemas |
| [07-admin-panel.md](07-admin-panel.md) | Screens and navigation of the admin panel |
| [08-main-user-flow.md](08-main-user-flow.md) | From an uploaded file to a shared map |

The reasons behind each choice are in [`../decisions/decision-log.md`](../decisions/decision-log.md).
