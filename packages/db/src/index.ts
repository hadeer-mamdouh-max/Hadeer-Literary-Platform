/**
 * @file packages/db/src/index.ts
 * Main entry point for @hadeer/db package.
 */

export * from './client.js';
export {
  AUDIT_DENIED_PAYLOAD_KEYS,
  AUDIT_GENESIS_PREVIOUS_HASH,
  AUDIT_LEDGER_ADVISORY_LOCK_KEY,
  AUDIT_LEDGER_ADVISORY_LOCK_KEY_HEX,
  appendAuditEvent,
  deriveAuditAdvisoryLockKey,
  encodeAuditField,
  sanitizeAuditPayload,
  verifyAuditLedgerInternal,
} from './audit.js';
export type {
  AuditActorType,
  AuditAppendInput,
  AuditPreimageTextFields,
  AuditVerifyResult,
  QueryExecutor,
} from './audit.js';
export * from './maintenance.js';
export * from './schema/index.js';
