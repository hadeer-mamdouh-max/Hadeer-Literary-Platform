import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';

describe('@hadeer/db root export surface', () => {
  it('omits internal audit hash helpers from the package root while keeping approved audit APIs', () => {
    expect('buildAuditPreimageBuffer' in root).toBe(false);
    expect('computeAuditSha256Hex' in root).toBe(false);
    expect('formatOccurredAtUtcMicros' in root).toBe(false);

    expect(typeof root.appendAuditEvent).toBe('function');
    expect(typeof root.verifyAuditLedgerInternal).toBe('function');
    expect(typeof root.deriveAuditAdvisoryLockKey).toBe('function');
    expect(typeof root.encodeAuditField).toBe('function');
    expect(typeof root.AUDIT_GENESIS_PREVIOUS_HASH).toBe('string');
    expect(typeof root.AUDIT_LEDGER_ADVISORY_LOCK_KEY).toBe('bigint');
    expect(typeof root.AUDIT_LEDGER_ADVISORY_LOCK_KEY_HEX).toBe('string');
  });
});
