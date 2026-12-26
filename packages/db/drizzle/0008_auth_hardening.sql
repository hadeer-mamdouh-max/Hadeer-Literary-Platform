-- Custom Drizzle SQL Migration 0008: Batch C Security & Maintenance Hardening (FIX 1 & FIX 11)
-- Preserves app's least-privilege grants (`SELECT, INSERT, UPDATE` on user_sessions & mfa_challenges;
-- `SELECT, INSERT, DELETE` on auth_rate_limit_attempts) without granting UPDATE/TRUNCATE on rate limits
-- or DELETE/TRUNCATE on user_sessions / mfa_challenges.

ALTER TABLE "public"."auth_rate_limit_attempts" ADD COLUMN "attempt_kind" varchar(16) DEFAULT 'failed' NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."auth_rate_limit_attempts" DROP CONSTRAINT "chk_auth_rate_limit_scope";
--> statement-breakpoint
ALTER TABLE "public"."auth_rate_limit_attempts" ADD CONSTRAINT "chk_auth_rate_limit_scope" CHECK (scope IN ('login', 'login_ip', 'totp'));
--> statement-breakpoint
ALTER TABLE "public"."auth_rate_limit_attempts" ADD CONSTRAINT "chk_auth_rate_limit_kind" CHECK (attempt_kind IN ('pending', 'failed'));
--> statement-breakpoint
CREATE INDEX "idx_auth_rate_limit_active" ON "public"."auth_rate_limit_attempts" USING btree ("bucket_key","scope","expires_at");
--> statement-breakpoint
CREATE INDEX "idx_mfa_challenges_expires" ON "public"."mfa_challenges" USING btree ("expires_at");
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
         WHERE expires_at <= now()
            OR consumed_at IS NOT NULL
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
ALTER FUNCTION public.purge_expired_auth_records() OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_expired_auth_records() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_expired_auth_records() TO app;
