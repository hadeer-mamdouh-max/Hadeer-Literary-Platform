-- ============================================================================
-- Phase 3 Batch 1 — Three-Role PostgreSQL Bootstrap Template (D-01 / N-01)
-- ============================================================================
-- PREREQUISITE: Execute once using a PostgreSQL administrative/superuser
-- connection (e.g., `postgres`) BEFORE running Drizzle migrations (`0000`–`0003`).
-- NEVER store or commit real passwords in this file. Substitute strong unique
-- passwords in your local/deployment secret manager before executing.
--
-- Roles provisioned:
--   1. `migrator`        : LOGIN role for MIGRATION_DATABASE_URL (owns schemas & tables)
--   2. `app`             : LOGIN role for runtime DATABASE_URL (least privilege)
--   3. `audit_writer`    : NOLOGIN role owning SECURITY DEFINER `public.audit_append`
--   4. `auth_maintainer` : NOLOGIN role owning SECURITY DEFINER `public.purge_expired_auth_records`
-- ============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'migrator') THEN
        CREATE ROLE migrator WITH
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION
            PASSWORD 'CHANGE_ME_MIGRATOR_PASSWORD';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'app') THEN
        CREATE ROLE app WITH
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            INHERIT
            NOREPLICATION
            PASSWORD 'CHANGE_ME_APP_PASSWORD';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audit_writer') THEN
        CREATE ROLE audit_writer WITH
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_maintainer') THEN
        CREATE ROLE auth_maintainer WITH
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION;
    END IF;
END
$$;

-- Allow `migrator` to transfer ownership of SECURITY DEFINER functions to their dedicated
-- NOLOGIN owners (`audit_writer`, `auth_maintainer`) via `ALTER FUNCTION ... OWNER TO ...`.
-- Crucially, `app` must NEVER be granted membership in `migrator`, `audit_writer`, or `auth_maintainer`.
GRANT audit_writer TO migrator WITH INHERIT FALSE, SET TRUE;
GRANT auth_maintainer TO migrator WITH INHERIT FALSE, SET TRUE;

-- Schema hardening: prevent untrusted object creation in `public` (PG 15+ defense-in-depth)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM app;
ALTER SCHEMA public OWNER TO migrator;
GRANT USAGE, CREATE ON SCHEMA public TO migrator;
GRANT USAGE ON SCHEMA public TO app;
GRANT USAGE ON SCHEMA public TO audit_writer;
GRANT USAGE ON SCHEMA public TO auth_maintainer;

-- Grant schema creation to `migrator` on the current database so Drizzle can
-- create and manage the `drizzle` migration-tracking schema cleanly.
DO $$
DECLARE
    v_db name := current_database();
BEGIN
    EXECUTE format('GRANT CREATE ON DATABASE %I TO migrator', v_db);
END
$$;
