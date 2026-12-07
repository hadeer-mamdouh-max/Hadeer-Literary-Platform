CREATE TABLE "organization_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"job_title" varchar(150) NOT NULL,
	"department" varchar(50) NOT NULL,
	"membership_status" varchar(20) DEFAULT 'ACTIVE' NOT NULL,
	"joined_at" date NOT NULL,
	"left_at" date,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_org_memberships_department" CHECK (department IN ('EXECUTIVE', 'EDITORIAL', 'TRANSLATION', 'AUDIO_PRODUCTION', 'MARKETING', 'OPERATIONS')),
	CONSTRAINT "chk_org_memberships_status" CHECK (membership_status IN ('ACTIVE', 'ON_LEAVE', 'TERMINATED')),
	CONSTRAINT "chk_tenure_dates" CHECK (left_at IS NULL OR left_at >= joined_at)
);
--> statement-breakpoint
CREATE TABLE "person_languages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"language_code" varchar(10) NOT NULL,
	"proficiency_type" varchar(25) NOT NULL,
	CONSTRAINT "uq_person_language_role" UNIQUE("person_id","language_code","proficiency_type"),
	CONSTRAINT "chk_person_languages_proficiency_type" CHECK (proficiency_type IN ('NATIVE', 'SOURCE_LANGUAGE', 'TARGET_LANGUAGE'))
);
--> statement-breakpoint
CREATE TABLE "persons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" varchar(120) NOT NULL,
	"display_name" varchar(200) NOT NULL,
	"legal_name" varchar(200),
	"pen_name" varchar(200),
	"bio_ast" jsonb,
	"avatar_r2_key" varchar(500),
	"website_url" varchar(500),
	"is_public_author" boolean DEFAULT false NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "persons_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "platform_owner" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"assigned_by" uuid,
	"ownership_transfer_token_hash" varchar(255),
	"ownership_transfer_expires_at" timestamp with time zone,
	CONSTRAINT "platform_owner_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "chk_platform_owner_singleton" CHECK (id = TRUE)
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" varchar(50) PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"role_id" varchar(50) NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"assigned_by" uuid,
	CONSTRAINT "uq_user_role" UNIQUE("user_id","role_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(255) NOT NULL,
	"person_id" uuid,
	"user_type" varchar(20) DEFAULT 'READER' NOT NULL,
	"account_status" varchar(20) DEFAULT 'ACTIVE' NOT NULL,
	"password_hash" varchar(255),
	"totp_secret_encrypted" text,
	"failed_login_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_person_id_unique" UNIQUE("person_id"),
	CONSTRAINT "chk_users_user_type" CHECK (user_type IN ('STAFF', 'READER')),
	CONSTRAINT "chk_users_account_status" CHECK (account_status IN ('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED'))
);
--> statement-breakpoint
CREATE TABLE "job_queue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue_name" varchar(50) NOT NULL,
	"payload" jsonb NOT NULL,
	"status" varchar(20) DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"locked_by" varchar(100),
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "chk_job_queue_status" CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER'))
);
--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_languages" ADD CONSTRAINT "person_languages_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_owner" ADD CONSTRAINT "platform_owner_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_owner" ADD CONSTRAINT "platform_owner_assigned_by_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_assigned_by_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "fk_users_person" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_org_memberships_person" ON "organization_memberships" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_person_languages_lookup" ON "person_languages" USING btree ("language_code","proficiency_type");--> statement-breakpoint
CREATE INDEX "idx_persons_slug" ON "persons" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "idx_persons_public_author" ON "persons" USING btree ("is_public_author") WHERE is_public_author = TRUE;--> statement-breakpoint
CREATE INDEX "idx_user_roles_user" ON "user_roles" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_users_email_status" ON "users" USING btree ("email","account_status");--> statement-breakpoint
CREATE INDEX "idx_job_queue_poll" ON "job_queue" USING btree ("queue_name","status","run_at") WHERE status = 'PENDING';