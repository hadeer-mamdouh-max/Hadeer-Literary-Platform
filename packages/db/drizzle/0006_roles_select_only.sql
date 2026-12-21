-- Custom Drizzle SQL Migration 0006: Restrict `app` to SELECT on `public.roles` (D-01 Least Privilege)
-- Preserves sequential migration order immediately after 0005_app_runtime_grants.
-- Rationale: `public.roles` stores six static reference rows seeded by 0002_seed_default_roles.sql
-- and is never mutated by the runtime `app` role. Reducing grants to SELECT enforces D-01 least privilege.

REVOKE ALL PRIVILEGES ON TABLE public.roles FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.roles FROM app;
--> statement-breakpoint
GRANT SELECT ON TABLE public.roles TO app;
