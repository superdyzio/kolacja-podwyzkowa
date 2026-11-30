-- Provisions one database of the app (own-postgres): the two roles, the database and, inside it, the schemas, the
-- pgcrypto extension and the default privileges. Run by the superuser, once per database; idempotent, so it may run
-- again at any time with no errors:
--
--   psql -v ON_ERROR_STOP=1 -v db=<name> -f db/provision.sql
--
-- Locally `npm run db:setup` runs it for kp_local (through `docker compose exec -T db psql … -f -`), CI runs it with the
-- runner's psql against its service container, and on the VPS the superuser runs it for kp_prod
-- (`sudo -u postgres psql -v ON_ERROR_STOP=1 -v db=kp_prod -f provision.sql`).
--
-- Roles (shared by every database of the cluster):
--   kp_owner  LOGIN, nothing else. Owns the database, its schemas and every object the migrations create
--             (`npm run db:migrate` connects as kp_owner through MIGRATION_DATABASE_URL).
--   kp_app    LOGIN, BYPASSRLS. The app (DATABASE_URL): DML on the tables and USAGE/SELECT on the sequences through
--             the default privileges below, EXECUTE on each function through the migration's own grant. Every table
--             has RLS on and no policies, hence BYPASSRLS.
-- No passwords in this file: `npm run db:setup` sets fixed local ones, on the VPS they are set with `\password`.
--
-- The database: created from template0 with ICU en-US collation (as the database the schema was built on) and the
-- session time zone UTC. An existing database is left as it is, apart from the time zone setting.

\set ON_ERROR_STOP on

\if :{?db}
\else
  \warn 'db/provision.sql needs the database name: psql -v ON_ERROR_STOP=1 -v db=<name> -f db/provision.sql'
  do $$ begin raise exception 'missing -v db=<name>'; end $$;
\endif

-- 1. Roles, created if missing; a re-run brings their attributes back to these.

select 'create role kp_owner login'
 where not exists (select from pg_catalog.pg_roles where rolname = 'kp_owner')
\gexec
alter role kp_owner with login nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

select 'create role kp_app login bypassrls'
 where not exists (select from pg_catalog.pg_roles where rolname = 'kp_app')
\gexec
alter role kp_app with login nosuperuser nocreatedb nocreaterole noreplication bypassrls;

-- 2. The database, created if missing (CREATE DATABASE cannot run in a DO block, hence \gexec).

select format(
  'create database %I owner kp_owner encoding %L template template0 locale_provider icu icu_locale %L locale %L',
  :'db', 'UTF8', 'en-US', 'C.UTF-8'
)
 where not exists (select from pg_catalog.pg_database where datname = :'db')
\gexec
alter database :"db" set timezone to 'UTC';

-- 3. Inside the database. Default privileges are per database, so they are set here too.

\connect :"db"

alter schema public owner to kp_owner;
revoke create on schema public from public;
grant usage on schema public to kp_app;

-- pgcrypto (gen_random_bytes for the link keys) lives in its own schema; the migrations call it as
-- extensions.gen_random_bytes and their own `create extension if not exists` finds it here.
create schema if not exists extensions authorization kp_owner;
alter schema extensions owner to kp_owner;
create extension if not exists pgcrypto with schema extensions;
grant usage on schema extensions to kp_app;

-- The migration ledger's schema (the table itself is created by `npm run db:migrate`).
create schema if not exists kp_meta authorization kp_owner;
alter schema kp_meta owner to kp_owner;
grant usage on schema kp_meta to kp_app;

-- Every table and sequence kp_owner creates in public is usable by the app.
alter default privileges for role kp_owner in schema public
  grant select, insert, update, delete on tables to kp_app;
alter default privileges for role kp_owner in schema public
  grant usage, select on sequences to kp_app;

-- No function kp_owner creates is executable by PUBLIC; each migration grants EXECUTE to kp_app per function. This
-- entry is GLOBAL on purpose (no `in schema`): a per-schema entry can only add to the built-in PUBLIC EXECUTE, never
-- take it away, so it would be a silent no-op.
alter default privileges for role kp_owner
  revoke execute on functions from public;
