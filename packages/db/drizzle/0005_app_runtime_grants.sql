-- Custom Drizzle SQL Migration 0005: Runtime Privileges for `app` on Batch 1 Tables (D-01 / N-01)
-- Preserves sequential migration order immediately after 0004_fix_audit_append_privileges.
-- Scope: additive least-privilege grants ONLY on the eight non-audit Batch 1 tables.
-- Sequence inspection (verified against 0000_mature_naoko.sql and 0001_lonely_tenebrous.sql):
--   None of these eight tables define SERIAL, BIGSERIAL, SMALLSERIAL, or IDENTITY columns;
--   primary keys are UUID (`gen_random_uuid()`), VARCHAR(50), or BOOLEAN (`DEFAULT true`).
--   Only `public.audit_ledger` has a sequence (`public.audit_ledger_sequence_number_seq`),
--   which remains untouched by this migration.
-- Audit ledger (`public.audit_ledger`), audit functions, and `0000`–`0004` privileges are untouched.

REVOKE ALL PRIVILEGES ON TABLE public.users FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.users FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.users TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.roles FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.roles FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.roles TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_roles FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_roles FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_roles TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.persons FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.persons FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.persons TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.person_languages FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.person_languages FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.person_languages TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.organization_memberships FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.organization_memberships FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.organization_memberships TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.job_queue FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.job_queue FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.job_queue TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.platform_owner FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.platform_owner FROM app;
--> statement-breakpoint
GRANT SELECT ON TABLE public.platform_owner TO app;
