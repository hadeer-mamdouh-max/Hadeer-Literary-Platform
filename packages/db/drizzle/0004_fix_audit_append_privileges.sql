DO $$
DECLARE
    v_fn_oid oid;
    v_owner_oid oid;
    v_audit_writer_oid oid;
    v_app_oid oid;
    v_acl_is_null boolean;
    v_acl_count integer;
    v_owner_entry_count integer;
    v_app_entry_count integer;
BEGIN
    -- Require the exact Drizzle migration execution identity.
    IF session_user <> 'migrator'
       OR current_user <> 'migrator' THEN
        RAISE EXCEPTION
            'Unexpected migration identity: session_user=%, current_user=%; expected migrator for both',
            session_user, current_user;
    END IF;

    SELECT oid INTO v_audit_writer_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'audit_writer'
      AND rolcanlogin = false
      AND rolsuper = false
      AND rolbypassrls = false;

    IF v_audit_writer_oid IS NULL THEN
        RAISE EXCEPTION
            'Required role audit_writer is missing or misconfigured';
    END IF;

    SELECT oid INTO v_app_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'app'
      AND rolcanlogin = true
      AND rolsuper = false
      AND rolbypassrls = false;

    IF v_app_oid IS NULL THEN
        RAISE EXCEPTION
            'Required role app is missing or misconfigured';
    END IF;

    v_fn_oid := pg_catalog.to_regprocedure(
        'public.audit_append(uuid, varchar, varchar, varchar, varchar, jsonb, inet, text)'
    );

    IF v_fn_oid IS NULL THEN
        RAISE EXCEPTION
            'Expected audit_append function does not exist';
    END IF;

    SELECT proowner
    INTO v_owner_oid
    FROM pg_catalog.pg_proc
    WHERE oid = v_fn_oid;

    IF v_owner_oid <> v_audit_writer_oid THEN
        RAISE EXCEPTION
            'Unexpected audit_append owner; expected audit_writer';
    END IF;

    IF NOT pg_catalog.pg_has_role(
        session_user, v_audit_writer_oid, 'SET'
    ) THEN
        RAISE EXCEPTION
            'Migration session cannot SET ROLE audit_writer';
    END IF;

    -- Execute the ACL repair strictly as the function owner.
    BEGIN
        EXECUTE 'SET ROLE audit_writer';

        REVOKE ALL ON FUNCTION
            public.audit_append(
                uuid, varchar, varchar, varchar,
                varchar, jsonb, inet, text
            )
        FROM PUBLIC;

        GRANT EXECUTE ON FUNCTION
            public.audit_append(
                uuid, varchar, varchar, varchar,
                varchar, jsonb, inet, text
            )
        TO app;

        EXECUTE 'SET ROLE NONE';

    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'SET ROLE NONE';
        RAISE;
    END;

    -- Verify effective privileges independently.
    IF pg_catalog.has_function_privilege(
        'public', v_fn_oid, 'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'PUBLIC still has effective EXECUTE';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'app', v_fn_oid, 'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'app lacks effective EXECUTE';
    END IF;

    -- Verify the exact explicit ACL, not merely effective privileges.
    SELECT
        pg_catalog.bool_and(p.proacl IS NULL),
        count(a.grantee),
        count(*) FILTER (
            WHERE a.grantee = v_audit_writer_oid
              AND a.grantor = v_audit_writer_oid
              AND a.privilege_type = 'EXECUTE'
              AND NOT a.is_grantable
        ),
        count(*) FILTER (
            WHERE a.grantee = v_app_oid
              AND a.grantor = v_audit_writer_oid
              AND a.privilege_type = 'EXECUTE'
              AND NOT a.is_grantable
        )
    INTO
        v_acl_is_null,
        v_acl_count,
        v_owner_entry_count,
        v_app_entry_count
    FROM pg_catalog.pg_proc p
    LEFT JOIN LATERAL
        pg_catalog.aclexplode(p.proacl) AS a ON true
    WHERE p.oid = v_fn_oid;

    IF v_acl_is_null
       OR v_acl_count <> 2
       OR v_owner_entry_count <> 1
       OR v_app_entry_count <> 1 THEN
        RAISE EXCEPTION
            'Unexpected audit_append ACL: expected exactly owner EXECUTE and app EXECUTE, both granted by audit_writer without grant option';
    END IF;

    -- Verify ownership and schema privilege boundaries.
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc
        WHERE oid = v_fn_oid
          AND proowner = v_audit_writer_oid
    ) THEN
        RAISE EXCEPTION
            'audit_writer is no longer the function owner';
    END IF;

    IF pg_catalog.has_schema_privilege(
        'audit_writer', 'public', 'CREATE'
    ) THEN
        RAISE EXCEPTION
            'audit_writer unexpectedly has CREATE on schema public';
    END IF;

    IF session_user <> 'migrator'
       OR current_user <> 'migrator' THEN
        RAISE EXCEPTION
            'Migration role was not restored before migration history update';
    END IF;
END
$$;
