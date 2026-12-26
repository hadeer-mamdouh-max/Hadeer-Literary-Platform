/**
 * @file packages/db/src/schema/identity.ts
 * Drizzle ORM schema definitions for Phase 3 Identity, Governance & People tables.
 * Strictly aligned with docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md (§4.1).
 */

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Represents a human being in the literary or organizational universe,
 * independent of authentication (ADR-06).
 */
export const persons = pgTable(
  'persons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: varchar('slug', { length: 120 }).notNull().unique(),
    displayName: varchar('display_name', { length: 200 }).notNull(),
    legalName: varchar('legal_name', { length: 200 }),
    penName: varchar('pen_name', { length: 200 }),
    bioAst: jsonb('bio_ast').$type<Record<string, unknown>>(),
    avatarR2Key: varchar('avatar_r2_key', { length: 500 }),
    websiteUrl: varchar('website_url', { length: 500 }),
    isPublicAuthor: boolean('is_public_author').notNull().default(false),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_persons_slug').on(table.slug),
    index('idx_persons_public_author')
      .on(table.isPublicAuthor)
      .where(sql`is_public_author = TRUE`),
  ]
);

/**
 * Represents an authenticated principal capable of acquiring sessions.
 * Preserves nullable UNIQUE person_id foreign key (0..1:0..1 association).
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    personId: uuid('person_id').unique(),
    userType: varchar('user_type', { length: 20 }).notNull().default('READER'),
    accountStatus: varchar('account_status', { length: 20 }).notNull().default('ACTIVE'),
    passwordHash: varchar('password_hash', { length: 255 }),
    totpSecretEncrypted: text('totp_secret_encrypted'),
    failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'fk_users_person',
      columns: [table.personId],
      foreignColumns: [persons.id],
    }).onDelete('set null'),
    check('chk_users_user_type', sql`user_type IN ('STAFF', 'READER')`),
    check(
      'chk_users_account_status',
      sql`account_status IN ('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED')`
    ),
    check('chk_users_reader_no_person', sql`user_type <> 'READER' OR person_id IS NULL`),
    check('chk_users_email_normalized', sql`email = LOWER(BTRIM(email))`),
    index('idx_users_email_status').on(table.email, table.accountStatus),
  ]
);

/**
 * Singleton invariant table guaranteeing at the storage engine level that
 * zero or one Platform Owner can exist (ADR-07, AIR-01).
 */
export const platformOwner = pgTable(
  'platform_owner',
  {
    id: boolean('id').primaryKey().default(true),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'restrict' }),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
    assignedBy: uuid('assigned_by').references(() => users.id),
    ownershipTransferTokenHash: varchar('ownership_transfer_token_hash', { length: 255 }),
    ownershipTransferExpiresAt: timestamp('ownership_transfer_expires_at', { withTimezone: true }),
  },
  () => [check('chk_platform_owner_singleton', sql`id = TRUE`)]
);

/**
 * Static RBAC role catalog (ADR-08).
 */
export const roles = pgTable('roles', {
  id: varchar('id', { length: 50 }).primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  description: text('description'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Role assignments mapping Users to Roles.
 */
export const userRoles = pgTable(
  'user_roles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: varchar('role_id', { length: 50 })
      .notNull()
      .references(() => roles.id, { onDelete: 'restrict' }),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
    assignedBy: uuid('assigned_by').references(() => users.id),
  },
  (table) => [
    unique('uq_user_role').on(table.userId, table.roleId),
    index('idx_user_roles_user').on(table.userId),
  ]
);

/**
 * Normalized language qualification registry for translators, editors, and bilingual authors (ADR-13).
 */
export const personLanguages = pgTable(
  'person_languages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => persons.id, { onDelete: 'cascade' }),
    languageCode: varchar('language_code', { length: 10 }).notNull(),
    proficiencyType: varchar('proficiency_type', { length: 25 }).notNull(),
  },
  (table) => [
    check(
      'chk_person_languages_proficiency_type',
      sql`proficiency_type IN ('NATIVE', 'SOURCE_LANGUAGE', 'TARGET_LANGUAGE')`
    ),
    unique('uq_person_language_role').on(table.personId, table.languageCode, table.proficiencyType),
    index('idx_person_languages_lookup').on(table.languageCode, table.proficiencyType),
  ]
);

/**
 * Models internal organizational tenure, job titles, and administrative departments.
 */
export const organizationMemberships = pgTable(
  'organization_memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => persons.id, { onDelete: 'restrict' }),
    jobTitle: varchar('job_title', { length: 150 }).notNull(),
    department: varchar('department', { length: 50 }).notNull(),
    membershipStatus: varchar('membership_status', { length: 20 }).notNull().default('ACTIVE'),
    joinedAt: date('joined_at').notNull(),
    leftAt: date('left_at'),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'chk_org_memberships_department',
      sql`department IN ('EXECUTIVE', 'EDITORIAL', 'TRANSLATION', 'AUDIO_PRODUCTION', 'MARKETING', 'OPERATIONS')`
    ),
    check(
      'chk_org_memberships_status',
      sql`membership_status IN ('ACTIVE', 'ON_LEAVE', 'TERMINATED')`
    ),
    check('chk_tenure_dates', sql`left_at IS NULL OR left_at >= joined_at`),
    index('idx_org_memberships_person').on(table.personId),
  ]
);

export type Person = typeof persons.$inferSelect;
export type NewPerson = typeof persons.$inferInsert;

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type PlatformOwner = typeof platformOwner.$inferSelect;
export type NewPlatformOwner = typeof platformOwner.$inferInsert;

export type Role = typeof roles.$inferSelect;
export type NewRole = typeof roles.$inferInsert;

export type UserRole = typeof userRoles.$inferSelect;
export type NewUserRole = typeof userRoles.$inferInsert;

export type PersonLanguage = typeof personLanguages.$inferSelect;
export type NewPersonLanguage = typeof personLanguages.$inferInsert;

export type OrganizationMembership = typeof organizationMemberships.$inferSelect;
export type NewOrganizationMembership = typeof organizationMemberships.$inferInsert;
