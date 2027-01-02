-- What a login that runs jobs may do in the job queue, the schema `workhorse` (D-279), and
-- what it may not. Run it as that login, or after SET ROLE; it stops at the first thing that
-- is wrong. scripts/smoke/two-instances.sh and scripts/upgrade-test/run.sh run it.
--
-- The queue keeps its history in tables of a day each, which its workers make and drop. Two
-- functions do that with the owner's rights. A new version of Workhorse that replaces one
-- takes the rights away, jobs go on, and nobody would notice: so it is tried here.
DO $$
DECLARE
  owner oid := (SELECT nspowner FROM pg_namespace WHERE nspname = 'workhorse');
  today date := (now() AT TIME ZONE 'UTC')::date;
  old_day date := today - 400;
  after_it timestamptz := (today - 399)::timestamp AT TIME ZONE 'UTC';
  parent text;
  made regclass;
  problem text;
BEGIN
  IF owner IS NULL THEN RAISE EXCEPTION 'there is no schema workhorse: karta-app did not install the queue'; END IF;
  IF pg_has_role(current_user, owner, 'MEMBER') THEN
    RAISE EXCEPTION '% is the owner of the queue, or a member of it', current_user;
  END IF;

  -- The rows of every table, and no table's structure.
  SELECT string_agg(c.relname, ', ') INTO problem
  FROM pg_class c
  WHERE c.relnamespace = 'workhorse'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
    AND NOT (has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT')
      AND has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE'));
  IF problem IS NOT NULL THEN RAISE EXCEPTION '% lacks rights on %', current_user, problem; END IF;
  IF has_schema_privilege('workhorse', 'CREATE') THEN
    RAISE EXCEPTION '% may make tables in workhorse', current_user;
  END IF;
  BEGIN
    DROP TABLE workhorse.task CASCADE;
    RAISE EXCEPTION '% may drop the queue''s tables', current_user;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF has_function_privilege('public', 'workhorse.create_history_day_v1(date)', 'EXECUTE')
    OR has_function_privilege('public', 'workhorse.retire_history_partitions_v1(text, timestamptz, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'every login may run the two functions that have the owner''s rights';
  END IF;

  -- A day of history: made, the owner's, and dropped.
  PERFORM workhorse.create_history_day_v1(old_day);
  FOREACH parent IN ARRAY ARRAY['task_event', 'attempt_history'] LOOP
    made := to_regclass(format('workhorse.%I', parent || '_' || to_char(old_day, 'YYYYMMDD')));
    IF made IS NULL THEN RAISE EXCEPTION 'no table of % was made for a day', parent; END IF;
    IF (SELECT relowner FROM pg_class WHERE oid = made) <> owner THEN
      RAISE EXCEPTION 'the table % is not the owner''s', made;
    END IF;
    PERFORM workhorse.retire_history_partitions_v1(parent, after_it, 52);
    IF EXISTS (SELECT FROM pg_class WHERE oid = made) THEN RAISE EXCEPTION 'the old table % is still there', made; END IF;
  END LOOP;

  -- The upkeep as a worker runs it, tomorrow. It reports what went wrong and raises nothing.
  SELECT string_agg(format('%s: %s', m.phase, m.error), '; ') INTO problem
  FROM workhorse.run_maintenance_v1(now() + interval '1 day') m WHERE m.error IS NOT NULL;
  IF problem IS NOT NULL THEN RAISE EXCEPTION 'the queue''s upkeep failed: %', problem; END IF;
  IF to_regclass('workhorse.task_event_' || to_char(today + 2, 'YYYYMMDD')) IS NULL THEN
    RAISE EXCEPTION 'the upkeep made no table for a day ahead';
  END IF;
END $$;
