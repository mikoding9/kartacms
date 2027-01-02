// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

export const TASK_DATA = {
  "queues": {
    "heavy": {
      "perWorker": 2,
      "perKey": 1,
      "turns": true
    },
    "loads": {
      "perWorker": 8,
      "turns": true
    },
    "light": {
      "perWorker": 12,
      "perKey": 1
    },
    "downloads": {
      "perWorker": 4,
      "atOnce": 4,
      "perKey": 1
    }
  },
  "tasks": {
    "noop": {
      "queue": "light",
      "attempts": 3,
      "timeoutSeconds": 30,
      "waitSeconds": 86400
    },
    "vector_ingest": {
      "queue": "loads",
      "budget": "ingest:{person}",
      "budgetSize": 4,
      "budgetSetting": "KARTA_USER_LOAD_CONCURRENCY",
      "attempts": 3,
      "timeoutSeconds": 7200,
      "timeoutSetting": "KARTA_INGEST_TIMEOUT_SECONDS",
      "waitSeconds": 259200
    },
    "raster_build": {
      "queue": "heavy",
      "key": "upload:{upload_id}",
      "budget": "raster:{person}",
      "budgetSize": 4,
      "budgetSetting": "KARTA_USER_LOAD_CONCURRENCY",
      "attempts": 3,
      "timeoutSeconds": 7200,
      "timeoutSetting": "KARTA_BUILD_TIMEOUT_SECONDS",
      "waitSeconds": 259200
    },
    "recipe_run": {
      "queue": "heavy",
      "budget": "recipe:{person}",
      "budgetSize": 4,
      "budgetSetting": "KARTA_USER_LOAD_CONCURRENCY",
      "attempts": 3,
      "timeoutSeconds": 900,
      "timeoutSetting": "KARTA_RECIPE_TIMEOUT_SECONDS",
      "waitSeconds": 259200
    },
    "vector_tile_build": {
      "queue": "heavy",
      "key": "layer:{layer_id}",
      "attempts": 3,
      "timeoutSeconds": 7200,
      "timeoutSetting": "KARTA_BUILD_TIMEOUT_SECONDS",
      "waitSeconds": 86400
    },
    "tile_cache_purge": {
      "queue": "light",
      "key": "purge:{layer_id}",
      "attempts": 3,
      "timeoutSeconds": 1800,
      "waitSeconds": 86400
    },
    "sprite_build": {
      "queue": "light",
      "key": "sprite:{sprite_set_id}",
      "attempts": 3,
      "timeoutSeconds": 600,
      "waitSeconds": 86400
    },
    "glyph_build": {
      "queue": "light",
      "attempts": 3,
      "timeoutSeconds": 900,
      "waitSeconds": 86400
    },
    "layer_create": {
      "queue": "light",
      "attempts": 3,
      "timeoutSeconds": 300,
      "waitSeconds": 86400
    },
    "layer_fields": {
      "queue": "light",
      "attempts": 3,
      "timeoutSeconds": 3600,
      "waitSeconds": 86400
    },
    "drop_uploaded_table": {
      "queue": "light",
      "attempts": 3,
      "timeoutSeconds": 300,
      "waitSeconds": 86400
    },
    "export": {
      "queue": "light",
      "budget": "export",
      "budgetSize": 2,
      "budgetSetting": "KARTA_EXPORT_CONCURRENCY",
      "attempts": 3,
      "timeoutSeconds": 3600,
      "timeoutSetting": "KARTA_EXPORT_TIMEOUT_SECONDS",
      "waitSeconds": 86400
    },
    "attachment_process": {
      "queue": "light",
      "budget": "attachment_process",
      "budgetSize": 2,
      "attempts": 3,
      "timeoutSeconds": 300,
      "waitSeconds": 86400
    },
    "attachment_import_read": {
      "queue": "light",
      "budget": "attachment_import_read",
      "budgetSize": 2,
      "attempts": 3,
      "timeoutSeconds": 3600,
      "waitSeconds": 86400
    },
    "attachment_import": {
      "queue": "light",
      "budget": "attachment_import",
      "budgetSize": 1,
      "attempts": 6,
      "retryPause": {
        "firstSeconds": 4,
        "factor": 4,
        "maxSeconds": 300
      },
      "timeoutSeconds": 28800,
      "waitSeconds": 86400
    },
    "cleanup": {
      "queue": "light",
      "key": "cleanup",
      "attempts": 1,
      "timeoutSeconds": 1800,
      "waitSeconds": 86400
    },
    "app_schedule_run": {
      "queue": "downloads",
      "key": "host:{host}",
      "budget": "downloads:{person}",
      "budgetSize": 2,
      "attempts": 4,
      "retryPause": {
        "firstSeconds": 5,
        "factor": 5,
        "maxSeconds": 300
      },
      "timeoutSeconds": 1800,
      "timeoutSetting": "KARTA_SCHEDULE_TIMEOUT_MS",
      "timeoutExtraSeconds": 900,
      "waitSeconds": 86400
    }
  }
} as const;
