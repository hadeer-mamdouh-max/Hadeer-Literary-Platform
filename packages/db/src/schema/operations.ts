/**
 * @file packages/db/src/schema/operations.ts
 * Drizzle ORM schema definitions for Phase 3 Operational Infrastructure tables.
 * Strictly aligned with docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md (§4.1)
 * and docs/architecture/ARCHITECTURE_CLARIFICATIONS.md (N-01, D-01, D-03).
 */

import { sql } from 'drizzle-orm';
import {
  bigserial,
  char,
  check,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './identity.js';

/**
 * Tamper-evident, append-only cryptographic audit ledger (ADR-11, AIR-04, AIR-05).
 * Runtime inserts must execute exclusively via `public.audit_append(...)` (`VOLATILE SECURITY DEFINER`).
 * `occurred_at` intentionally omits any column-level default so only the append function's single
 * captured `clock_timestamp()` value is persisted and hashed.
 */
export const auditLedger = pgTable(
  'audit_ledger',
  {
    sequenceNumber: bigserial('sequence_number', { mode: 'bigint' }).primaryKey(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
    actorType: varchar('actor_type', { length: 30 }).notNull(),
    action: varchar('action', { length: 100 }).notNull(),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: varchar('entity_id', { length: 128 }).notNull(),
    payloadSnapshot: jsonb('payload_snapshot')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
    previousHash: char('previous_hash', { length: 64 }).notNull(),
    currentHash: char('current_hash', { length: 64 }).notNull(),
  },
  (table) => [
    check(
      'chk_audit_ledger_actor_type',
      sql`actor_type IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER', 'SYSTEM_INTERNAL', 'PAYMENT_WEBHOOK')`
    ),
    check(
      'chk_audit_ledger_actor_integrity',
      sql`actor_type NOT IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER') OR actor_user_id IS NOT NULL`
    ),
    check('chk_audit_ledger_previous_hash_hex', sql`previous_hash ~ '^[0-9a-f]{64}$'`),
    check('chk_audit_ledger_current_hash_hex', sql`current_hash ~ '^[0-9a-f]{64}$'`),
    index('idx_audit_ledger_entity').on(table.entityType, table.entityId),
    index('idx_audit_ledger_actor').on(table.actorUserId, table.occurredAt),
  ]
);

/**
 * PostgreSQL-native ACID transactional task dispatcher (ADR-03).
 * Consumers claim jobs using `SELECT ... FOR UPDATE SKIP LOCKED`.
 */
export const jobQueue = pgTable(
  'job_queue',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    queueName: varchar('queue_name', { length: 50 }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: varchar('status', { length: 20 }).notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: varchar('locked_by', { length: 100 }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'chk_job_queue_status',
      sql`status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER')`
    ),
    index('idx_job_queue_poll')
      .on(table.queueName, table.status, table.runAt)
      .where(sql`status = 'PENDING'`),
  ]
);

export type AuditLedger = typeof auditLedger.$inferSelect;
export type NewAuditLedger = typeof auditLedger.$inferInsert;

export type JobQueue = typeof jobQueue.$inferSelect;
export type NewJobQueue = typeof jobQueue.$inferInsert;
