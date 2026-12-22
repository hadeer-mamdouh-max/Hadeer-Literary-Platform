-- Custom Drizzle SQL Migration 0007: Batch C Authentication & Security Foundation
-- Adds non-destructive email normalization CHECK constraint on `public.users`,
-- creates `user_sessions`, `mfa_challenges`, `user_totp_state`, and `auth_rate_limit_attempts`,
-- and applies explicit D-01 least-privilege runtime grants for `app`.

ALTER TABLE "public"."users" ADD CONSTRAINT "chk_users_email_normalized" CHECK (email = LOWER(BTRIM(email)));
--> statement-breakpoint
CREATE TABLE "public"."user_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" char(64) NOT NULL,
	"csrf_token_hash" char(64) NOT NULL,
	"authentication_level" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"authenticated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reauthenticated_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"ip_address" "inet",
	"user_agent" text,
	CONSTRAINT "user_sessions_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "chk_user_sessions_auth_level" CHECK (authentication_level IN ('password', 'mfa')),
	CONSTRAINT "chk_user_sessions_token_hash_hex" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "chk_user_sessions_csrf_hash_hex" CHECK (csrf_token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "chk_user_sessions_expiry_bounds" CHECK (idle_expires_at <= absolute_expires_at)
);
--> statement-breakpoint
ALTER TABLE "public"."user_sessions" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_user_sessions_user" ON "public"."user_sessions" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "idx_user_sessions_active_expiry" ON "public"."user_sessions" USING btree ("idle_expires_at","absolute_expires_at") WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE "public"."mfa_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"ip_address" "inet",
	"user_agent" text,
	CONSTRAINT "mfa_challenges_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "chk_mfa_challenges_token_hash_hex" CHECK (token_hash ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "public"."mfa_challenges" ADD CONSTRAINT "mfa_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_mfa_challenges_user_expires" ON "public"."mfa_challenges" USING btree ("user_id","expires_at");
--> statement-breakpoint
CREATE TABLE "public"."user_totp_state" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"pending_secret_encrypted" text,
	"pending_expires_at" timestamp with time zone,
	"last_verified_step" bigint,
	"enabled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_user_totp_state_pending_format" CHECK (pending_secret_encrypted IS NULL OR pending_secret_encrypted ~ '^v[0-9]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$')
);
--> statement-breakpoint
ALTER TABLE "public"."user_totp_state" ADD CONSTRAINT "user_totp_state_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "public"."auth_rate_limit_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bucket_key" char(64) NOT NULL,
	"scope" varchar(20) NOT NULL,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chk_auth_rate_limit_bucket_hex" CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "chk_auth_rate_limit_scope" CHECK (scope IN ('login', 'totp'))
);
--> statement-breakpoint
CREATE INDEX "idx_auth_rate_limit_bucket_time" ON "public"."auth_rate_limit_attempts" USING btree ("bucket_key","attempted_at");
--> statement-breakpoint
CREATE INDEX "idx_auth_rate_limit_expires" ON "public"."auth_rate_limit_attempts" USING btree ("expires_at");
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_sessions FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_sessions FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_sessions TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.mfa_challenges FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.mfa_challenges FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.mfa_challenges TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_totp_state FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.user_totp_state FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_totp_state TO app;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.auth_rate_limit_attempts FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.auth_rate_limit_attempts FROM app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE public.auth_rate_limit_attempts TO app;
