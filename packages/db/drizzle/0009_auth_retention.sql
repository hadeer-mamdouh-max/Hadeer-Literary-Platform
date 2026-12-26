-- Custom Drizzle SQL Migration 0009: Auth Retention, Role Ownership & TOTP IP Rate-Limit Bucket (F3, F4, F8)
-- Do not modify migrations 0000 through 0008.
-- F8: Expands chk_auth_rate_limit_scope to include `totp_ip`.
-- F4: Preserves consumed mfa_challenges rows for 1 hour after consumption even past expires_at.
-- F3: Moves ownership of `public.purge_expired_auth_records()` to dedicated NOLOGIN `auth_maintainer`
--     holding ONLY USAGE on schema public and SELECT, DELETE on user_sessions, mfa_challenges,
--     and auth_rate_limit_attempts (zero TRUNCATE, zero audit_ledger/users access, PUBLIC locked out).

ALTER TABLE "public"."auth_rate_limit_attempts" DROP CONSTRAINT "chk_auth_rate_limit_scope";
--> statement-breakpoint
ALTER TABLE "public"."auth_rate_limit_attempts" ADD CONSTRAINT "chk_auth_rate_limit_scope" CHECK (scope IN ('login', 'login_ip', 'totp', 'totp_ip'));
--> statement-breakpoint
DO $$
DECLARE
    v_exec_role_oid oid;
    v_exec_can_create_role boolean := false;
    v_exec_is_super boolean := false;
    v_migrator_oid oid;
    v_app_oid oid;
    v_maintainer_oid oid;
    v_maintainer_can_login boolean;
    v_maintainer_is_super boolean;
    v_maintainer_createdb boolean;
    v_maintainer_createrole boolean;
    v_maintainer_replication boolean;
    v_maintainer_bypassrls boolean;
    v_unexpected_member text;
BEGIN
    SELECT oid, (rolsuper OR rolcreaterole), rolsuper
      INTO v_exec_role_oid, v_exec_can_create_role, v_exec_is_super
      FROM pg_catalog.pg_roles
     WHERE rolname = current_user;

    SELECT oid INTO v_migrator_oid
      FROM pg_catalog.pg_roles
     WHERE rolname = 'migrator';

    IF v_migrator_oid IS NULL THEN
        RAISE EXCEPTION 'Required role "migrator" does not exist.';
    END IF;

    SELECT oid INTO v_app_oid
      FROM pg_catalog.pg_roles
     WHERE rolname = 'app';

    IF v_app_oid IS NULL THEN
        RAISE EXCEPTION 'Required role "app" does not exist.';
    END IF;

    SELECT
        oid,
        rolcanlogin,
        rolsuper,
        rolcreatedb,
        rolcreaterole,
        rolreplication,
        rolbypassrls
      INTO
        v_maintainer_oid,
        v_maintainer_can_login,
        v_maintainer_is_super,
        v_maintainer_createdb,
        v_maintainer_createrole,
        v_maintainer_replication,
        v_maintainer_bypassrls
      FROM pg_catalog.pg_roles
     WHERE rolname = 'auth_maintainer';

    IF v_maintainer_oid IS NULL THEN
        IF NOT v_exec_can_create_role THEN
            RAISE EXCEPTION
                'Role "auth_maintainer" is missing and current migration role "%" cannot create roles (NOCREATEROLE). Provision "auth_maintainer" via packages/db/sql/bootstrap_roles.sql as superuser first.',
                current_user
                USING ERRCODE = '42501';
        END IF;

        CREATE ROLE auth_maintainer WITH
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION
            NOBYPASSRLS;

        SELECT
            oid,
            rolcanlogin,
            rolsuper,
            rolcreatedb,
            rolcreaterole,
            rolreplication,
            rolbypassrls
          INTO
            v_maintainer_oid,
            v_maintainer_can_login,
            v_maintainer_is_super,
            v_maintainer_createdb,
            v_maintainer_createrole,
            v_maintainer_replication,
            v_maintainer_bypassrls
          FROM pg_catalog.pg_roles
         WHERE rolname = 'auth_maintainer';
    END IF;

    IF v_maintainer_oid IS NULL
       OR v_maintainer_can_login
       OR v_maintainer_is_super
       OR v_maintainer_createdb
       OR v_maintainer_createrole
       OR v_maintainer_replication
       OR v_maintainer_bypassrls THEN
        RAISE EXCEPTION
            'Role "auth_maintainer" violates least-privilege NOLOGIN configuration.';
    END IF;

    -- Inspect existing memberships before modifying anything: ensure `app` has zero direct
    -- or indirect membership in `migrator` or `auth_maintainer`.
    SELECT r.rolname
      INTO v_unexpected_member
      FROM (
        WITH RECURSIVE role_tree AS (
            SELECT m.roleid
              FROM pg_catalog.pg_auth_members m
             WHERE m.member = v_app_oid
            UNION
            SELECT m.roleid
              FROM pg_catalog.pg_auth_members m
              JOIN role_tree rt ON rt.roleid = m.member
        )
        SELECT roleid FROM role_tree
      ) AS tree
      JOIN pg_catalog.pg_roles r ON r.oid = tree.roleid
     WHERE r.oid IN (v_migrator_oid, v_maintainer_oid)
     LIMIT 1;

    IF v_unexpected_member IS NOT NULL THEN
        RAISE EXCEPTION
            'Unexpected role membership detected: "app" must never be a member of "%".',
            v_unexpected_member;
    END IF;

    -- Ensure `migrator` has explicit PostgreSQL 16 SET membership on `auth_maintainer`
    -- (unless migrating directly as a superuser), granting it only if current user has authority.
    IF NOT v_exec_is_super AND NOT pg_catalog.pg_has_role(v_migrator_oid, v_maintainer_oid, 'SET') THEN
        IF v_exec_can_create_role OR EXISTS (
            SELECT 1
              FROM pg_catalog.pg_auth_members m
             WHERE m.roleid = v_maintainer_oid
               AND m.member = v_exec_role_oid
               AND m.admin_option = true
        ) THEN
            EXECUTE 'GRANT auth_maintainer TO migrator WITH INHERIT FALSE, SET TRUE';
        ELSE
            RAISE EXCEPTION
                'Role "migrator" lacks PostgreSQL 16 SET membership on "auth_maintainer". Run packages/db/sql/bootstrap_roles.sql (GRANT auth_maintainer TO migrator WITH INHERIT FALSE, SET TRUE) as superuser before migration 0009.'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF current_user = 'migrator' AND NOT pg_catalog.pg_has_role(session_user, v_maintainer_oid, 'SET') THEN
        RAISE EXCEPTION
            'Migration session "%" cannot SET ROLE auth_maintainer under PostgreSQL 16.',
            session_user
            USING ERRCODE = '42501';
    END IF;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.purge_expired_auth_records()
RETURNS TABLE (
    deleted_sessions bigint,
    deleted_mfa_challenges bigint,
    deleted_rate_limit_attempts bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_deleted_sessions bigint := 0;
    v_deleted_challenges bigint := 0;
    v_deleted_rate_limits bigint := 0;
BEGIN
    WITH deleted AS (
        DELETE FROM public.user_sessions
         WHERE absolute_expires_at <= now()
            OR idle_expires_at <= now()
            OR (revoked_at IS NOT NULL AND revoked_at <= now() - interval '24 hours')
        RETURNING 1
    )
    SELECT pg_catalog.count(*)::bigint INTO v_deleted_sessions FROM deleted;

    WITH deleted AS (
        DELETE FROM public.mfa_challenges
         WHERE (consumed_at IS NULL AND expires_at <= now())
            OR (consumed_at IS NOT NULL AND consumed_at <= now() - interval '1 hour')
        RETURNING 1
    )
    SELECT pg_catalog.count(*)::bigint INTO v_deleted_challenges FROM deleted;

    WITH deleted AS (
        DELETE FROM public.auth_rate_limit_attempts
         WHERE expires_at <= now()
        RETURNING 1
    )
    SELECT pg_catalog.count(*)::bigint INTO v_deleted_rate_limits FROM deleted;

    deleted_sessions := v_deleted_sessions;
    deleted_mfa_challenges := v_deleted_challenges;
    deleted_rate_limit_attempts := v_deleted_rate_limits;
    RETURN NEXT;
END;
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO auth_maintainer;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM auth_maintainer;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_sessions FROM auth_maintainer;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE public.user_sessions TO auth_maintainer;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.mfa_challenges FROM auth_maintainer;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE public.mfa_challenges TO auth_maintainer;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.auth_rate_limit_attempts FROM auth_maintainer;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE public.auth_rate_limit_attempts TO auth_maintainer;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.audit_ledger FROM auth_maintainer;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.users FROM auth_maintainer;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO auth_maintainer;
--> statement-breakpoint
ALTER FUNCTION public.purge_expired_auth_records() OWNER TO auth_maintainer;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM auth_maintainer;
--> statement-breakpoint
DO $$
DECLARE
    v_fn_oid oid;
    v_maintainer_oid oid;
    v_app_oid oid;
    v_acl_is_null boolean;
    v_acl_count integer;
    v_owner_entry_count integer;
    v_app_entry_count integer;
    v_initial_user text := current_user;
BEGIN
    SELECT oid INTO v_maintainer_oid
      FROM pg_catalog.pg_roles
     WHERE rolname = 'auth_maintainer'
       AND rolcanlogin = false
       AND rolsuper = false
       AND rolbypassrls = false;

    IF v_maintainer_oid IS NULL THEN
        RAISE EXCEPTION 'Required role auth_maintainer is missing or misconfigured';
    END IF;

    SELECT oid INTO v_app_oid
      FROM pg_catalog.pg_roles
     WHERE rolname = 'app'
       AND rolcanlogin = true
       AND rolsuper = false
       AND rolbypassrls = false;

    IF v_app_oid IS NULL THEN
        RAISE EXCEPTION 'Required role app is missing or misconfigured';
    END IF;

    v_fn_oid := pg_catalog.to_regprocedure('public.purge_expired_auth_records()');
    IF v_fn_oid IS NULL THEN
        RAISE EXCEPTION 'Expected public.purge_expired_auth_records() function does not exist';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_proc p
         WHERE p.oid = v_fn_oid
           AND p.proowner = v_maintainer_oid
           AND p.prosecdef = true
           AND p.provolatile = 'v'
    ) THEN
        RAISE EXCEPTION 'purge_expired_auth_records() does not match expected owner/SECURITY DEFINER/VOLATILE attributes';
    END IF;

    IF NOT pg_catalog.has_schema_privilege('auth_maintainer', 'public', 'USAGE')
       OR pg_catalog.has_schema_privilege('auth_maintainer', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'auth_maintainer schema privileges on public are misconfigured';
    END IF;

    BEGIN
        EXECUTE 'SET ROLE auth_maintainer';

        REVOKE ALL ON FUNCTION public.purge_expired_auth_records() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.purge_expired_auth_records() TO app;

        EXECUTE 'SET ROLE NONE';
    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'SET ROLE NONE';
        RAISE;
    END;

    IF current_user <> v_initial_user THEN
        RAISE EXCEPTION 'Migration execution role was not restored after SET ROLE auth_maintainer';
    END IF;

    IF pg_catalog.has_function_privilege('public', v_fn_oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'PUBLIC still has effective EXECUTE on public.purge_expired_auth_records()';
    END IF;

    IF NOT pg_catalog.has_function_privilege('app', v_fn_oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'app lacks effective EXECUTE on public.purge_expired_auth_records()';
    END IF;

    SELECT
        pg_catalog.bool_and(p.proacl IS NULL),
        count(a.grantee),
        count(*) FILTER (
            WHERE a.grantee = v_maintainer_oid
              AND a.grantor = v_maintainer_oid
              AND a.privilege_type = 'EXECUTE'
              AND NOT a.is_grantable
        ),
        count(*) FILTER (
            WHERE a.grantee = v_app_oid
              AND a.grantor = v_maintainer_oid
              AND a.privilege_type = 'EXECUTE'
              AND NOT a.is_grantable
        )
      INTO
        v_acl_is_null,
        v_acl_count,
        v_owner_entry_count,
        v_app_entry_count
      FROM pg_catalog.pg_proc p
      LEFT JOIN LATERAL pg_catalog.aclexplode(p.proacl) AS a ON true
     WHERE p.oid = v_fn_oid;

    IF v_acl_is_null
       OR v_acl_count <> 2
       OR v_owner_entry_count <> 1
       OR v_app_entry_count <> 1 THEN
        RAISE EXCEPTION
            'Unexpected purge_expired_auth_records() ACL: expected owner EXECUTE and app EXECUTE only, granted by auth_maintainer without grant option';
    END IF;
END
$$;
