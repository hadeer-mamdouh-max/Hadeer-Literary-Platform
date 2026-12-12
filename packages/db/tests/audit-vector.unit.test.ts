import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_GENESIS_PREVIOUS_HASH,
  AUDIT_LEDGER_ADVISORY_LOCK_KEY,
  AUDIT_LEDGER_ADVISORY_LOCK_KEY_HEX,
  buildAuditPreimageBuffer,
  computeAuditSha256Hex,
  deriveAuditAdvisoryLockKey,
  encodeAuditField,
  formatOccurredAtUtcMicros,
} from '../src/audit.js';
import {
  DETERMINISTIC_AUDIT_VECTORS,
  VECTOR_GENESIS_ARABIC_EMPTY_UA,
  VECTOR_SECOND_UUID_INET,
} from './audit-test-vector.js';

describe('D-03 Audit Ledger Deterministic Preimage & SHA-256 Unit Tests', () => {
  it('derives the documented 64-bit signed advisory lock key from SHA-256("audit_ledger")', () => {
    const derived = deriveAuditAdvisoryLockKey();
    const expectedHex = createHash('sha256')
      .update('audit_ledger', 'utf8')
      .digest()
      .subarray(0, 8)
      .toString('hex');

    expect(derived.firstEightBytesHex).toBe(expectedHex);
    expect(derived.firstEightBytesHex).toBe(AUDIT_LEDGER_ADVISORY_LOCK_KEY_HEX);
    expect(derived.signedInt64).toBe(AUDIT_LEDGER_ADVISORY_LOCK_KEY);
    expect(derived.signedInt64).toBe(4939529883782066788n);
    expect(AUDIT_GENESIS_PREVIOUS_HASH).toBe('0'.repeat(64));
  });

  it('distinguishes SQL NULL from empty string using exact 0x00 / 0x01 framing', () => {
    const nullEncoded = encodeAuditField(null);
    const emptyEncoded = encodeAuditField('');

    expect(nullEncoded.toString('hex')).toBe('0000000000');
    expect(emptyEncoded.toString('hex')).toBe('0100000000');
    expect(nullEncoded.equals(emptyEncoded)).toBe(false);
  });

  it('encodes UTF-8 byte length rather than UTF-16 character length for multibyte strings', () => {
    const value = VECTOR_GENESIS_ARABIC_EMPTY_UA.entityId;
    expect(value.length).toBe(19);
    expect(Buffer.byteLength(value, 'utf8')).toBe(23);

    const encoded = encodeAuditField(value);
    expect(encoded.readUInt8(0)).toBe(0x01);
    expect(encoded.readUInt32BE(1)).toBe(23);
    expect(encoded.subarray(5).toString('utf8')).toBe(value);
  });

  it('formats timestamps in UTC with exactly 6 fractional microsecond digits', () => {
    const formatted = formatOccurredAtUtcMicros(new Date('2026-12-09T12:00:00.123Z'));
    expect(formatted).toBe('2026-12-09T12:00:00.123000Z');
  });

  it.each(DETERMINISTIC_AUDIT_VECTORS)(
    'matches exact preimage bytes and SHA-256 digest for vector: $name',
    (vector) => {
      const preimage = buildAuditPreimageBuffer({
        previousHash: vector.previousHash,
        actorUserId: vector.actorUserId,
        actorType: vector.actorType,
        action: vector.action,
        entityType: vector.entityType,
        entityId: vector.entityId,
        payloadSnapshotText: vector.payloadSnapshotText,
        ipAddressText: vector.ipAddressText,
        userAgent: vector.userAgent,
        occurredAtUtcIsoMicros: vector.occurredAtUtcIsoMicros,
      });

      expect(preimage.length).toBe(vector.expectedPreimageByteLength);
      expect(preimage.toString('hex')).toBe(vector.expectedPreimageHex);

      const digest = computeAuditSha256Hex(preimage);
      expect(digest).toBe(vector.expectedSha256Hex);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
  );

  it('canonicalizes uppercase UUID actorUserId to lowercase matching PostgreSQL uuid::text', () => {
    const uppercaseUuid = VECTOR_SECOND_UUID_INET.actorUserId!.toUpperCase();
    const preimage = buildAuditPreimageBuffer({
      previousHash: VECTOR_SECOND_UUID_INET.previousHash,
      actorUserId: uppercaseUuid,
      actorType: VECTOR_SECOND_UUID_INET.actorType,
      action: VECTOR_SECOND_UUID_INET.action,
      entityType: VECTOR_SECOND_UUID_INET.entityType,
      entityId: VECTOR_SECOND_UUID_INET.entityId,
      payloadSnapshotText: VECTOR_SECOND_UUID_INET.payloadSnapshotText,
      ipAddressText: VECTOR_SECOND_UUID_INET.ipAddressText,
      userAgent: VECTOR_SECOND_UUID_INET.userAgent,
      occurredAtUtcIsoMicros: VECTOR_SECOND_UUID_INET.occurredAtUtcIsoMicros,
    });

    expect(preimage.toString('hex')).toBe(VECTOR_SECOND_UUID_INET.expectedPreimageHex);
    expect(computeAuditSha256Hex(preimage)).toBe(VECTOR_SECOND_UUID_INET.expectedSha256Hex);
  });

  it('preserves user text verbatim without trimming or case normalization', () => {
    const base = buildAuditPreimageBuffer({
      previousHash: VECTOR_GENESIS_ARABIC_EMPTY_UA.previousHash,
      actorUserId: VECTOR_GENESIS_ARABIC_EMPTY_UA.actorUserId,
      actorType: VECTOR_GENESIS_ARABIC_EMPTY_UA.actorType,
      action: VECTOR_GENESIS_ARABIC_EMPTY_UA.action,
      entityType: VECTOR_GENESIS_ARABIC_EMPTY_UA.entityType,
      entityId: VECTOR_GENESIS_ARABIC_EMPTY_UA.entityId,
      payloadSnapshotText: VECTOR_GENESIS_ARABIC_EMPTY_UA.payloadSnapshotText,
      ipAddressText: VECTOR_GENESIS_ARABIC_EMPTY_UA.ipAddressText,
      userAgent: 'Agent ',
      occurredAtUtcIsoMicros: VECTOR_GENESIS_ARABIC_EMPTY_UA.occurredAtUtcIsoMicros,
    });
    const trimmed = buildAuditPreimageBuffer({
      previousHash: VECTOR_GENESIS_ARABIC_EMPTY_UA.previousHash,
      actorUserId: VECTOR_GENESIS_ARABIC_EMPTY_UA.actorUserId,
      actorType: VECTOR_GENESIS_ARABIC_EMPTY_UA.actorType,
      action: VECTOR_GENESIS_ARABIC_EMPTY_UA.action,
      entityType: VECTOR_GENESIS_ARABIC_EMPTY_UA.entityType,
      entityId: VECTOR_GENESIS_ARABIC_EMPTY_UA.entityId,
      payloadSnapshotText: VECTOR_GENESIS_ARABIC_EMPTY_UA.payloadSnapshotText,
      ipAddressText: VECTOR_GENESIS_ARABIC_EMPTY_UA.ipAddressText,
      userAgent: 'Agent',
      occurredAtUtcIsoMicros: VECTOR_GENESIS_ARABIC_EMPTY_UA.occurredAtUtcIsoMicros,
    });

    expect(computeAuditSha256Hex(base)).not.toBe(computeAuditSha256Hex(trimmed));
  });

  it('rejects invalid dates, malformed previousHash, non-UUID actorUserId, and malformed timestamps', () => {
    expect(() => formatOccurredAtUtcMicros(new Date('not-a-date'))).toThrow(RangeError);

    expect(() =>
      buildAuditPreimageBuffer({
        previousHash: 'A'.repeat(64),
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: 'TEST',
        entityType: 'audit_ledger',
        entityId: '1',
        payloadSnapshotText: '{}',
        ipAddressText: null,
        userAgent: null,
        occurredAtUtcIsoMicros: '2026-12-09T12:00:00.000000Z',
      })
    ).toThrow(RangeError);

    expect(() =>
      buildAuditPreimageBuffer({
        previousHash: AUDIT_GENESIS_PREVIOUS_HASH,
        actorUserId: 'not-a-uuid',
        actorType: 'STAFF_USER',
        action: 'TEST',
        entityType: 'audit_ledger',
        entityId: '1',
        payloadSnapshotText: '{}',
        ipAddressText: null,
        userAgent: null,
        occurredAtUtcIsoMicros: '2026-12-09T12:00:00.000000Z',
      })
    ).toThrow(RangeError);

    expect(() =>
      buildAuditPreimageBuffer({
        previousHash: AUDIT_GENESIS_PREVIOUS_HASH,
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: 'TEST',
        entityType: 'audit_ledger',
        entityId: '1',
        payloadSnapshotText: '{}',
        ipAddressText: null,
        userAgent: null,
        occurredAtUtcIsoMicros: '2026-12-09T12:00:00Z',
      })
    ).toThrow(RangeError);
  });
});

describe('D-01 Drizzle Configuration Connection Separation', () => {
  it('requires MIGRATION_DATABASE_URL (and never falls back to DATABASE_URL) for migrate', async () => {
    const originalArgv = [...process.argv];
    const originalMigrationUrl = process.env.MIGRATION_DATABASE_URL;
    const originalRuntimeUrl = process.env.DATABASE_URL;

    try {
      vi.resetModules();
      process.argv = ['node', 'drizzle-kit', 'migrate'];
      delete process.env.MIGRATION_DATABASE_URL;
      process.env.DATABASE_URL = 'postgresql://app:secret@localhost:5432/hadeer_db';

      await expect(import('../drizzle.config.js')).rejects.toThrow(
        /MIGRATION_DATABASE_URL environment variable is required/
      );
    } finally {
      process.argv = originalArgv;
      if (originalMigrationUrl === undefined) {
        delete process.env.MIGRATION_DATABASE_URL;
      } else {
        process.env.MIGRATION_DATABASE_URL = originalMigrationUrl;
      }
      if (originalRuntimeUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalRuntimeUrl;
      }
    }
  });

  it('loads cleanly offline for generate without MIGRATION_DATABASE_URL or DATABASE_URL', async () => {
    const originalArgv = [...process.argv];
    const originalMigrationUrl = process.env.MIGRATION_DATABASE_URL;
    const originalRuntimeUrl = process.env.DATABASE_URL;

    try {
      vi.resetModules();
      process.argv = ['node', 'drizzle-kit', 'generate'];
      delete process.env.MIGRATION_DATABASE_URL;
      delete process.env.DATABASE_URL;

      const mod = await import('../drizzle.config.js');
      expect(mod.default).toBeDefined();
      expect(mod.default.dialect).toBe('postgresql');
    } finally {
      process.argv = originalArgv;
      if (originalMigrationUrl === undefined) {
        delete process.env.MIGRATION_DATABASE_URL;
      } else {
        process.env.MIGRATION_DATABASE_URL = originalMigrationUrl;
      }
      if (originalRuntimeUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalRuntimeUrl;
      }
    }
  });
});
