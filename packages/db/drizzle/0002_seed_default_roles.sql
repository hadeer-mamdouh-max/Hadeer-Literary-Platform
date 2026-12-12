-- Custom Drizzle SQL Migration 0002: Default RBAC Role Catalog Seed (Phase 3 Batch 1)
-- Preserves sequential migration order immediately after 0001_lonely_tenebrous.
-- Idempotent insert (`ON CONFLICT (id) DO NOTHING`); does NOT seed `platform_owner` or user accounts.

INSERT INTO "public"."roles" ("id", "name", "description")
VALUES
  ('ADMIN', 'Administrator', 'Administrative governance with all capabilities except ownership transfer'),
  ('EDITOR', 'Editor', 'Editorial authority across works, expressions, editions, persons, and staff directory'),
  ('DATA_ANALYST', 'Data Analyst', 'Read-only aggregated analytics, audit ledger inspection, and masked directory access'),
  ('PROOFREADER', 'Proofreader', 'Scoped expression management for assigned literary expressions'),
  ('CONTRIBUTING_AUTHOR', 'Contributing Author', 'Draft creation and scoped expression management without direct publishing'),
  ('READER', 'Reader', 'Standard consumer reader access to purchased library entitlements and profile')
ON CONFLICT ("id") DO NOTHING;
