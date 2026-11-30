-- The privileges of one role on everything in schema public (own-postgres), one tab-separated line per object and
-- privilege: kind, object, privilege, granted (true/false). Read-only; any role may run it:
--
--   psql -X -A -t -F "$(printf '\t')" -v ON_ERROR_STOP=1 -v role=kp_app -d <database> -f db/privileges.sql
--
-- Kinds: table (the seven table privileges), sequence (SELECT, UPDATE, USAGE), function (EXECUTE, by identity
-- signature) and function-public (EXECUTE of PUBLIC). Same shape as context/changes/own-postgres/baseline/
-- privileges.tsv; scripts/db-parity-check.mjs compares the two.

\if :{?role}
\else
  \warn 'db/privileges.sql needs the role: psql -v role=<name> ... -f db/privileges.sql'
  do $$ begin raise exception 'missing -v role=<name>'; end $$;
\endif

select kind, object, privilege, granted::text
  from (
    select 'table' as kind, c.relname::text as object, p.privilege,
           pg_catalog.has_table_privilege(:'role', c.oid, p.privilege) as granted
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p (privilege)
     where n.nspname = 'public' and c.relkind in ('r', 'p')
    union all
    select 'sequence', c.relname::text, p.privilege, pg_catalog.has_sequence_privilege(:'role', c.oid, p.privilege)
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     cross join unnest(array['SELECT', 'UPDATE', 'USAGE']) as p (privilege)
     where n.nspname = 'public' and c.relkind = 'S'
    union all
    select 'function', f.proname || '(' || pg_catalog.pg_get_function_identity_arguments(f.oid) || ')', 'EXECUTE',
           pg_catalog.has_function_privilege(:'role', f.oid, 'EXECUTE')
      from pg_catalog.pg_proc f
      join pg_catalog.pg_namespace n on n.oid = f.pronamespace
     where n.nspname = 'public'
    union all
    select 'function-public', f.proname || '(' || pg_catalog.pg_get_function_identity_arguments(f.oid) || ')',
           'EXECUTE', pg_catalog.has_function_privilege('public', f.oid, 'EXECUTE')
      from pg_catalog.pg_proc f
      join pg_catalog.pg_namespace n on n.oid = f.pronamespace
     where n.nspname = 'public'
  ) as privileges
 order by kind, object, privilege;
