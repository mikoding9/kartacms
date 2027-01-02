-- kartaCMS's database setup (D-047, D-144), run by whoever owns the server:
-- the bundled image runs it once as the superuser (initdb/10-karta.sh), and
-- scripts/db-setup.sh runs it against a PostgreSQL someone else runs, as an
-- admin role that may create roles and databases. kartaCMS itself never needs
-- superuser.
--
-- psql variables: owner_pw, app_pw, worker_pw, data_schema, and hatchet_pw
-- (leave it unset when Hatchet keeps its data elsewhere, e.g. Hatchet Cloud).
-- Running it again changes nothing that exists, passwords included.
--
-- With `instance` set, it makes one of several instances on this server (D-209):
-- the database <instance> and the logins <instance>_owner, _app and _worker.
-- karta_app and karta_worker are then groups without a login, which hold the
-- rights that the migrations grant. Those rights count in every database, so
-- CONNECT is what separates instances: never grant it to the groups.
-- `connection_limit`, if set, is for the instance's app and worker logins each.
\set ON_ERROR_STOP on
SET client_min_messages = warning;

\if :{?instance}
  \set db :instance
  \set owner_role :instance '_owner'
  \set app_role :instance '_app'
  \set worker_role :instance '_worker'

  -- A single install's karta_app may log in and connect to its database, so
  -- every member of it could too.
  SELECT 'DO $$ BEGIN RAISE EXCEPTION ''karta_app or karta_worker can log in here: this server has a single install of kartaCMS. Use another server for instances.''; END $$'
  WHERE EXISTS (SELECT FROM pg_roles WHERE rolname IN ('karta_app', 'karta_worker') AND rolcanlogin)
  \gexec
  -- Never take over a database that this script did not make.
  SELECT format('DO $$ BEGIN RAISE EXCEPTION USING MESSAGE = %L; END $$',
    format('there is already a database "%s" that is not a kartaCMS instance', :'db'))
  WHERE EXISTS (SELECT FROM pg_database WHERE datname = :'db')
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'owner_role')
  \gexec

  SELECT format('CREATE ROLE %I NOLOGIN', r.name)
  FROM (VALUES ('karta_app'), ('karta_worker')) AS r(name)
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r.name)
  \gexec
\else
  -- Beside instances, karta_app is their group: CONNECT for it would let them all in.
  SELECT 'DO $$ BEGIN RAISE EXCEPTION ''karta_app or karta_worker is a group here: this server has instances of kartaCMS. Use --instance, or another server.''; END $$'
  WHERE EXISTS (SELECT FROM pg_roles WHERE rolname IN ('karta_app', 'karta_worker') AND NOT rolcanlogin)
  \gexec
  \set db karta
  \set owner_role karta_owner
  \set app_role karta_app
  \set worker_role karta_worker
\endif

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', r.name, r.pw)
FROM (VALUES (:'owner_role', :'owner_pw'), (:'app_role', :'app_pw'), (:'worker_role', :'worker_pw')) AS r(name, pw)
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r.name)
\gexec

\if :{?instance}
  GRANT karta_app TO :"app_role";
  GRANT karta_worker TO :"worker_role";
  \if :{?connection_limit}
    ALTER ROLE :"app_role" CONNECTION LIMIT :connection_limit;
    ALTER ROLE :"worker_role" CONNECTION LIMIT :connection_limit;
  \endif
\endif

-- An admin who is not a superuser (a provider's) must be a member of the roles
-- it makes schemas and default privileges for.
SELECT format('GRANT %I, %I TO CURRENT_USER', :'owner_role', :'worker_role')
WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
\gexec

SELECT format('CREATE DATABASE %I', :'db') WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db')
\gexec

-- Nobody connects to a database unless granted; Hatchet cannot reach karta.
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO :"owner_role", :"app_role", :"worker_role";
-- The migration role creates kartaCMS's schemas (CREATE SCHEMA IF NOT EXISTS
-- checks this privilege even when the schema exists). The job queue makes temporary
-- tables, as that role, when it makes the tables for its next days.
GRANT CREATE, TEMPORARY ON DATABASE :"db" TO :"owner_role";

\if :{?hatchet_pw}
SELECT format('CREATE ROLE hatchet LOGIN PASSWORD %L', :'hatchet_pw')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hatchet')
\gexec
SELECT 'GRANT hatchet TO CURRENT_USER' WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
\gexec
SELECT 'CREATE DATABASE hatchet OWNER hatchet' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'hatchet')
\gexec
REVOKE ALL ON DATABASE hatchet FROM PUBLIC;
GRANT CONNECT ON DATABASE hatchet TO hatchet;
\endif

\connect :"db"
SET client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS postgis;

-- kartaCMS's own schemas, owned by the migration role.
CREATE SCHEMA IF NOT EXISTS karta AUTHORIZATION :"owner_role";
CREATE SCHEMA IF NOT EXISTS :"data_schema" AUTHORIZATION :"owner_role";

GRANT USAGE ON SCHEMA karta TO karta_app, karta_worker;
GRANT USAGE ON SCHEMA :"data_schema" TO karta_app;
GRANT USAGE, CREATE ON SCHEMA :"data_schema" TO karta_worker;

-- Tables the worker creates from uploads are readable by the app (D-050),
-- and their rows editable, never their structure (D-127). The worker also
-- grants this itself on each table it creates.
ALTER DEFAULT PRIVILEGES FOR ROLE :"worker_role" IN SCHEMA :"data_schema"
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO karta_app;
ALTER DEFAULT PRIVILEGES FOR ROLE :"worker_role" IN SCHEMA :"data_schema"
  GRANT USAGE ON SEQUENCES TO karta_app;
