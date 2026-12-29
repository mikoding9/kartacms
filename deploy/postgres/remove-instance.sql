-- Removes one of several instances on a PostgreSQL server (D-255): the database
-- <instance> and the logins <instance>_owner, _app and _worker, as setup.sql
-- made them (D-209). scripts/db-setup.sh --remove-instance runs it, as the role
-- that made the instance or as a superuser.
--
-- psql variables: instance, and remove. Without `remove` it only looks, and
-- changes nothing. The script reads its answer from the lines it prints:
--   state=nothing     no database and no logins of that name
--   state=connected   this connection is to the instance's own database
--   refuse:<reason>   the name is not an instance made by setup.sql
--   state=not-owner   this role may not drop the database or the logins
--   state=database    an instance with its database
--   state=logins      the logins of an instance whose database is gone
--   state=sessions    with `remove`: someone is connected; a line for each follows
--   step=database, step=logins, step=done   with `remove`: what it is about to do
--
-- It never touches the groups karta_app and karta_worker, connects to no
-- other database, and drops nothing but that database and those three roles.
\set ON_ERROR_STOP on
SET client_min_messages = warning;

\set owner_role :instance '_owner'
\set app_role :instance '_app'
\set worker_role :instance '_worker'

SELECT
  EXISTS (SELECT FROM pg_database WHERE datname = :'instance') AS has_db,
  (SELECT count(*) FROM pg_roles WHERE rolname IN (:'owner_role', :'app_role', :'worker_role')) AS logins,
  current_database() = :'instance' AS connected
\gset

SELECT NOT :'has_db'::boolean AND :logins = 0 AS nothing
\gset
\if :nothing
  \echo state=nothing
  \quit
\endif

\if :connected
  \echo state=connected
  \quit
\endif

-- Nothing marks an instance, so it is known by what setup.sql leaves: the two
-- groups, the three logins, their membership and their CONNECT.
SELECT coalesce((SELECT CASE
  WHEN :logins = 0 THEN
    format('there is a database of that name, but none of the logins %s, %s and %s', :'owner_role', :'app_role', :'worker_role')
  WHEN :logins < 3 THEN
    format('only %s of the logins %s, %s and %s exist', :logins, :'owner_role', :'app_role', :'worker_role')
  WHEN (SELECT count(*) FROM pg_roles WHERE rolname IN ('karta_app', 'karta_worker')) < 2 THEN
    'the groups karta_app and karta_worker are not both on this server'
  WHEN EXISTS (SELECT FROM pg_roles WHERE rolname IN ('karta_app', 'karta_worker') AND rolcanlogin) THEN
    'karta_app or karta_worker can log in here, so this server has a single install of kartaCMS'
  WHEN NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'owner_role' AND rolcanlogin)
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'app_role' AND rolcanlogin)
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'worker_role' AND rolcanlogin) THEN
    format('%s, %s and %s can not all log in', :'owner_role', :'app_role', :'worker_role')
  WHEN NOT EXISTS (
    SELECT FROM pg_auth_members m
    JOIN pg_roles g ON g.oid = m.roleid
    JOIN pg_roles u ON u.oid = m.member
    WHERE g.rolname = 'karta_app' AND u.rolname = :'app_role'
  ) THEN format('%s is not a member of the group karta_app', :'app_role')
  WHEN NOT EXISTS (
    SELECT FROM pg_auth_members m
    JOIN pg_roles g ON g.oid = m.roleid
    JOIN pg_roles u ON u.oid = m.member
    WHERE g.rolname = 'karta_worker' AND u.rolname = :'worker_role'
  ) THEN format('%s is not a member of the group karta_worker', :'worker_role')
  WHEN :'has_db'::boolean AND NOT (
    SELECT bool_and(has_database_privilege(r.oid, d.oid, 'CONNECT'))
    FROM pg_roles r, pg_database d
    WHERE d.datname = :'instance' AND r.rolname IN (:'owner_role', :'app_role', :'worker_role')
  ) THEN format('%s, %s and %s may not all connect to the database', :'owner_role', :'app_role', :'worker_role')
END), '') AS reason
\gset
SELECT :'reason' <> '' AS refused
\gset
\if :refused
  SELECT 'refuse:' || :'reason';
  \quit
\endif

-- DROP DATABASE is for its owner, DROP ROLE for a role with CREATEROLE that
-- has ADMIN on each login (PostgreSQL 16 and later; before that CREATEROLE was
-- enough). Asked here, so that nothing is left half removed for lack of rights.
SELECT NOT (
  me.rolsuper
  OR (
    me.rolcreaterole
    AND (
      current_setting('server_version_num')::int < 160000
      OR (
        SELECT bool_and(pg_has_role(r.oid, 'USAGE WITH ADMIN OPTION'))
        FROM pg_roles r
        WHERE r.rolname IN (:'owner_role', :'app_role', :'worker_role')
      )
    )
    AND coalesce((SELECT pg_has_role(d.datdba, 'USAGE') FROM pg_database d WHERE d.datname = :'instance'), true)
  )
) AS not_owner
FROM pg_roles me
WHERE me.rolname = current_user
\gset
\if :not_owner
  \echo state=not-owner
  \quit
\endif

\if :has_db
  \echo state=database
\else
  \echo state=logins
\endif

\if :{?remove}
  -- Never by force: a session that is cut off may be in the middle of a job.
  SELECT count(*) > 0 AS busy FROM pg_stat_activity WHERE datname = :'instance'
  \gset
  \if :busy
    \echo state=sessions
    SELECT format('  %s as %s, application %s', count(*),
      coalesce(usename::text, '(unknown)'), coalesce(nullif(application_name, ''), '(not named)'))
    FROM pg_stat_activity
    WHERE datname = :'instance'
    GROUP BY usename, application_name
    ORDER BY usename, application_name;
    \quit
  \endif

  \if :has_db
    \echo step=database
    DROP DATABASE :"instance";
  \endif
  \echo step=logins
  DROP ROLE :"owner_role", :"app_role", :"worker_role";
  \echo step=done
\endif
