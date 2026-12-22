# Migrations

`karta-app` applies these at start, as the migration role (`karta_owner` in the
Compose setup), under a PostgreSQL advisory lock so that several replicas can
start at once (D-039). The journal is `karta.schema_migrations`.

- **Generated** by drizzle-kit from `src/db/schema.ts`:
  `pnpm --filter @karta/server db:generate`.
- **Hand-written**, for what drizzle-kit cannot express (grants, the unlogged
  tile cache, extensions): `pnpm --filter @karta/server db:generate --custom --name=<name>`,
  then write the SQL into the empty file it creates.

Rules:

- Each object is created once, in its final form, in the migration that
  introduced it (D-138): later changes to its columns, constraints, indexes,
  enum values, functions or grants were folded back into that migration
  before 0.2.0. A foreign key to a table made later sits with that table.
- Don't edit a migration once a release that contains it is deployed. Until
  then, history may be rewritten the same way; check with the maintainer.
- 0000 creates the schema with `IF NOT EXISTS`, because it may exist.
- Grants to `karta_app` and `karta_worker` run only if the role exists (D-050).
  `karta_app` gets read/write on new tables through default privileges; grant
  `karta_worker` each table it needs explicitly.
- The `karta_data` schema has a configurable name, so it is set up in code
  (`src/db/setup.ts`), not here.
