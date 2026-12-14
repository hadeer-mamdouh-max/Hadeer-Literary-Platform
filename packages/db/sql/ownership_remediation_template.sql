-- ============================================================================
-- Existing-Database Ownership Remediation Template (DO NOT RUN BLINDLY)
-- ============================================================================
-- Use ONLY if an existing project database previously ran Batch 1 migrations
-- under a non-`migrator` role (e.g., `postgres` under the earlier single-URL setup)
-- and requires PostgreSQL DDL object ownership transfer after explicit DBA/owner review.
--
-- Scope & Architecture Note:
--   - Transfers PostgreSQL DDL ownership (`migrator`) per D-01 only.
--   - Transferring ownership of table `public.platform_owner` to `migrator` does
--     NOT populate or resolve the application-level `platform_owner` singleton row
--     bootstrap (ADR-07 / AIR-01), which remains separate and pending.
--   - `public.audit_append(...)` is intentionally EXCLUDED from `OWNER TO migrator`
--     because D-01 requires it to remain owned by `audit_writer` (`NOLOGIN`).
--
-- Prerequisites:
--   1. Run read-only ownership inspection first:
--      SELECT schemaname, tablename, tableowner
--      FROM pg_tables
--      WHERE schemaname IN ('public', 'drizzle')
--      ORDER BY 1, 2;
--
--      SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, r.rolname AS owner
--      FROM pg_proc p
--      JOIN pg_namespace n ON n.oid = p.pronamespace
--      JOIN pg_roles r ON r.oid = p.proowner
--      WHERE n.nspname = 'public' AND p.proname LIKE 'audit_%'
--      ORDER BY 2;
--   2. Execute `bootstrap_roles.sql` first so `migrator`, `app`, and `audit_writer` exist.
--   3. Only transfer objects that actually exist and belong to this project.
--   4. Execute as an administrative/current-owner role ONLY after human review.
-- ============================================================================

DO $$
DECLARE
    v_table text;
    v_tables text[] := ARRAY[
        'users',
        'platform_owner',
        'roles',
        'user_roles',
        'persons',
        'person_languages',
        'organization_memberships',
        'audit_ledger',
        'job_queue'
    ];
    v_fn_sig text;
    v_fn_oid oid;
    v_migrator_owned_functions text[] := ARRAY[
        'public.audit_build_preimage(text, uuid, text, text, text, text, jsonb, inet, text, timestamp with time zone)',
        'public.audit_verify_chain()'
    ];
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'drizzle') THEN
        EXECUTE 'ALTER SCHEMA drizzle OWNER TO migrator';
        IF EXISTS (
            SELECT 1 FROM pg_catalog.pg_tables
            WHERE schemaname = 'drizzle' AND tablename = '__drizzle_migrations'
        ) THEN
            EXECUTE 'ALTER TABLE drizzle.__drizzle_migrations OWNER TO migrator';
        END IF;
    END IF;

    FOREACH v_table IN ARRAY v_tables LOOP
        IF EXISTS (
            SELECT 1 FROM pg_catalog.pg_tables
            WHERE schemaname = 'public' AND tablename = v_table
        ) THEN
            EXECUTE pg_catalog.format('ALTER TABLE public.%I OWNER TO migrator', v_table);
        END IF;
    END LOOP;

    FOREACH v_fn_sig IN ARRAY v_migrator_owned_functions LOOP
        v_fn_oid := pg_catalog.to_regprocedure(v_fn_sig);
        IF v_fn_oid IS NOT NULL THEN
            EXECUTE pg_catalog.format(
                'ALTER FUNCTION %s OWNER TO migrator',
                v_fn_oid::regprocedure
            );
        END IF;
    END LOOP;
END
$$;
