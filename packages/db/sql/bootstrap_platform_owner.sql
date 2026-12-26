-- ============================================================================
-- Phase 3 — Manual Platform Owner Bootstrap Script (D-02 / ADR-07 / AIR-01)
-- ============================================================================
-- PREREQUISITE & EXECUTION RULES:
--   - Run MANUALLY ONCE after database migrations (`0000`–`0005`) have completed.
--   - Must be executed via `psql` as a PostgreSQL superuser or appropriately
--     privileged `migrator` role.
--   - Creates the initial singleton Platform Owner record (`public.platform_owner`).
--   - Safe to rerun idempotently with the EXACT SAME `owner_email`.
--   - Fails loudly and rolls back if `owner_email` is missing/empty/whitespace
--     or if `public.platform_owner` is already bound to a different user.
--   - Contains PLACEHOLDERS ONLY and NO real credentials, emails, or personal data.
--
-- Usage example:
--   psql "$MIGRATION_DATABASE_URL" -v owner_email='owner@example.invalid' -f packages/db/sql/bootstrap_platform_owner.sql
-- ============================================================================

\set ON_ERROR_STOP on

-- Required parameter: pass via `psql -v owner_email='...'` (no fallback default).
-- Placeholder addresses such as `owner@example.invalid` are explicitly rejected.

BEGIN;

\if :{?owner_email}
SELECT pg_catalog.set_config('app.bootstrap_owner_email', :'owner_email', true);
\endif

DO $$
DECLARE
    -- Dedicated advisory lock key reserved exclusively for Platform Owner bootstrap:
    -- First 8 bytes of SHA-256('platform_owner_bootstrap') = 0x86b93c16f53a9809
    -- Interpreted as big-endian signed 64-bit integer = -8738887532634531831.
    -- Distinct from `audit_ledger` lock key (4939529883782066788) and not shared
    -- with any other subsystem; automatically released at transaction end.
    c_bootstrap_lock_key CONSTANT bigint := -8738887532634531831;

    v_owner_email text;
    v_email text;
    v_user_id uuid;
    v_user_type text;
    v_account_status text;
    v_existing_owner_user_id uuid;
    v_final_owner_user_id uuid;
BEGIN
    -- Fail loudly before acquiring locks or mutating database state if `owner_email`
    -- is undefined, empty, whitespace-only, or an unreplaced placeholder address.
    v_owner_email := pg_catalog.current_setting('app.bootstrap_owner_email', true);
    IF v_owner_email IS NULL
       OR pg_catalog.btrim(v_owner_email) = ''
       OR pg_catalog.lower(pg_catalog.btrim(v_owner_email)) = 'owner@example.invalid' THEN
        RAISE EXCEPTION
            'Missing or invalid psql variable `owner_email` (undefined, empty, whitespace-only, and placeholder emails are not permitted)'
            USING ERRCODE = '22023';
    END IF;

    v_email := pg_catalog.lower(pg_catalog.btrim(v_owner_email));

    -- Acquire transaction-level advisory lock prior to user/owner resolution so concurrent
    -- bootstrap invocations serialize safely and release on COMMIT/ROLLBACK.
    PERFORM pg_catalog.pg_advisory_xact_lock(c_bootstrap_lock_key);

    -- Look up existing user using normalized email equality (`users.email` UNIQUE + chk_users_email_normalized).
    SELECT u.id, u.user_type, u.account_status
      INTO v_user_id, v_user_type, v_account_status
      FROM public.users AS u
     WHERE u.email = v_email;

    -- Reject an existing user unless they are explicitly an ACTIVE STAFF account;
    -- never convert a READER or reactivate a DEACTIVATED/SUSPENDED/PENDING account.
    IF v_user_id IS NOT NULL THEN
        IF v_user_type <> 'STAFF' OR v_account_status <> 'ACTIVE' THEN
            RAISE EXCEPTION
                'Invalid existing user for platform owner bootstrap (email %, user_id %): requires user_type=STAFF and account_status=ACTIVE, found user_type=% and account_status=%',
                v_email,
                v_user_id,
                v_user_type,
                v_account_status
                USING ERRCODE = '22023';
        END IF;
    END IF;

    -- Inspect whether a singleton Platform Owner already exists before inserting a new user
    -- so a conflicting owner never leaves behind an inserted user row.
    SELECT po.user_id
      INTO v_existing_owner_user_id
      FROM public.platform_owner AS po
     WHERE po.id = TRUE;

    IF v_existing_owner_user_id IS NOT NULL THEN
        IF v_user_id IS NULL THEN
            RAISE EXCEPTION
                'Platform owner conflict: platform_owner already exists (user_id=%) and no user exists for email %',
                v_existing_owner_user_id,
                v_email
                USING ERRCODE = '23505';
        END IF;

        IF v_existing_owner_user_id <> v_user_id THEN
            RAISE EXCEPTION
                'Platform owner conflict: existing platform_owner user_id (%) differs from user_id (%) for email %',
                v_existing_owner_user_id,
                v_user_id,
                v_email
                USING ERRCODE = '23505';
        END IF;
    END IF;

    -- Insert initial STAFF user only if no user with this exact normalized email exists.
    IF v_user_id IS NULL THEN
        INSERT INTO public.users (email, user_type, account_status, password_hash)
        VALUES (v_email, 'STAFF', 'ACTIVE', NULL)
        RETURNING id INTO v_user_id;
    END IF;

    -- Insert singleton platform_owner row idempotently without altering any existing owner.
    INSERT INTO public.platform_owner (id, user_id)
    VALUES (TRUE, v_user_id)
    ON CONFLICT (id) DO NOTHING;

    -- Mandatory post-insert consistency check ensuring the singleton row references the
    -- exact resolved user and never passes silently on conflict.
    SELECT po.user_id
      INTO v_final_owner_user_id
      FROM public.platform_owner AS po
     WHERE po.id = TRUE;

    IF v_final_owner_user_id IS NULL OR v_final_owner_user_id <> v_user_id THEN
        RAISE EXCEPTION
            'Platform owner verification failed: platform_owner.user_id (%) does not match expected user_id (%)',
            v_final_owner_user_id,
            v_user_id
            USING ERRCODE = '23505';
    END IF;
END
$$;

COMMIT;
