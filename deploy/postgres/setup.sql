-- kartaCMS's database setup (D-047, D-144), run by whoever owns the server:
-- the bundled image runs it once as the superuser (initdb/10-karta.sh), and
-- scripts/db-setup.sh runs it against a PostgreSQL someone else runs, as an
-- admin role that may create roles and databases. kartaCMS itself never needs
-- superuser.
--
-- psql variables: owner_pw, app_pw, worker_pw, data_schema, and hatchet_pw
-- (leave it unset when Hatchet keeps its data elsewhere, e.g. Hatchet Cloud).
-- Running it again changes nothing that exists, passwords included.
\set ON_ERROR_STOP on
SET client_min_messages = warning;

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', r.name, r.pw)
FROM (VALUES ('karta_owner', :'owner_pw'), ('karta_app', :'app_pw'), ('karta_worker', :'worker_pw')) AS r(name, pw)
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r.name)
\gexec

SELECT 'CREATE DATABASE karta' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'karta')
\gexec

-- Nobody connects to a database unless granted; Hatchet cannot reach karta.
REVOKE ALL ON DATABASE karta FROM PUBLIC;
GRANT CONNECT ON DATABASE karta TO karta_owner, karta_app, karta_worker;
-- The migration role creates kartaCMS's schemas (CREATE SCHEMA IF NOT EXISTS
-- checks this privilege even when the schema exists).
GRANT CREATE ON DATABASE karta TO karta_owner;

\if :{?hatchet_pw}
SELECT format('CREATE ROLE hatchet LOGIN PASSWORD %L', :'hatchet_pw')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hatchet')
\gexec
SELECT 'CREATE DATABASE hatchet OWNER hatchet' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'hatchet')
\gexec
REVOKE ALL ON DATABASE hatchet FROM PUBLIC;
GRANT CONNECT ON DATABASE hatchet TO hatchet;
\endif

\connect karta
SET client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS postgis;

-- kartaCMS's own schemas, owned by the migration role.
CREATE SCHEMA IF NOT EXISTS karta AUTHORIZATION karta_owner;
CREATE SCHEMA IF NOT EXISTS :"data_schema" AUTHORIZATION karta_owner;

GRANT USAGE ON SCHEMA karta TO karta_app, karta_worker;
GRANT USAGE ON SCHEMA :"data_schema" TO karta_app;
GRANT USAGE, CREATE ON SCHEMA :"data_schema" TO karta_worker;

-- Tables the worker creates from uploads are readable by the app (D-050),
-- and their rows editable, never their structure (D-127). The worker also
-- grants this itself on each table it creates.
ALTER DEFAULT PRIVILEGES FOR ROLE karta_worker IN SCHEMA :"data_schema"
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO karta_app;
ALTER DEFAULT PRIVILEGES FOR ROLE karta_worker IN SCHEMA :"data_schema"
  GRANT USAGE ON SEQUENCES TO karta_app;
