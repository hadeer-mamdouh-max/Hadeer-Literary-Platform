import { describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS_PREVIOUS_HASH,
  appendAuditEvent,
  buildAuditPreimageBuffer,
  computeAuditSha256Hex,
  formatOccurredAtUtcMicros,
  sanitizeAuditPayload,
  type QueryExecutor,
} from '../src/audit.js';
import { DETERMINISTIC_AUDIT_VECTORS } from './audit-test-vector.js';

describe('AIR-09 Centralized Audit Payload Sanitisation', () => {
  it('strips all denied secret categories recursively across camelCase, snake_case, and kebab-case inside appendAuditEvent without mutating caller input or breaking safe metadata', async () => {
    const capturedQueries: Array<{ sqlText: string; values: unknown[] }> = [];
    const fixedOccurredAt = new Date('2026-12-28T10:15:30.123Z');

    const mockExecutor: QueryExecutor = {
      async query<TRow extends Record<string, unknown>>(sqlText: string, values: unknown[] = []) {
        capturedQueries.push({ sqlText, values });
        const persistedPayload = JSON.parse(String(values[5] ?? '{}')) as Record<string, unknown>;
        const preimage = buildAuditPreimageBuffer({
          previousHash: AUDIT_GENESIS_PREVIOUS_HASH,
          actorUserId: (values[0] as string | null) ?? null,
          actorType: String(values[1]),
          action: String(values[2]),
          entityType: String(values[3]),
          entityId: String(values[4]),
          payloadSnapshotText: JSON.stringify(persistedPayload),
          ipAddressText: (values[6] as string | null) ?? null,
          userAgent: (values[7] as string | null) ?? null,
          occurredAtUtcIsoMicros: formatOccurredAtUtcMicros(fixedOccurredAt),
        });
        const currentHash = computeAuditSha256Hex(preimage);
        return {
          rows: [
            {
              sequence_number: '1',
              occurred_at: fixedOccurredAt,
              actor_user_id: values[0],
              actor_type: values[1],
              action: values[2],
              entity_type: values[3],
              entity_id: values[4],
              payload_snapshot: persistedPayload,
              ip_address: values[6],
              user_agent: values[7],
              previous_hash: AUDIT_GENESIS_PREVIOUS_HASH,
              current_hash: currentHash,
            } as unknown as TRow,
          ],
        };
      },
    };

    const originalPayload: Record<string, unknown> = {
      // Safe metadata explicitly required to survive
      stage: 'mfa_totp',
      reason: 'audit_test',
      role: 'ADMIN',
      entityId: 'user-123',
      sessionId: 'sess-456',
      tokenType: 'bearer',
      tokenCount: 2,
      // Top-level denied fields across categories and casing styles
      password: 'SECRET_VAL_PASSWORD',
      new_password: 'SECRET_VAL_NEW_PASSWORD',
      'current-password': 'SECRET_VAL_CURRENT_PASSWORD',
      passwordHash: 'SECRET_VAL_PASSWORD_HASH',
      passwd: 'SECRET_VAL_PASSWD',
      passphrase: 'SECRET_VAL_PASSPHRASE',
      totpSecret: 'SECRET_VAL_TOTP_SECRET',
      totp_secret_encrypted: 'SECRET_VAL_TOTP_ENC',
      'pending-secret-encrypted': 'SECRET_VAL_PENDING_ENC',
      secretBase32: 'SECRET_VAL_BASE32',
      otpSecret: 'SECRET_VAL_OTP_SECRET',
      totpCode: '123456',
      otp_code: '654321',
      'mfa-code': '112233',
      provisioningUri: 'SECRET_VAL_PROVISIONING_URI',
      manualEntryKey: 'SECRET_VAL_MANUAL_KEY',
      sessionToken: 'SECRET_VAL_SESSION_TOKEN',
      raw_session_token: 'SECRET_VAL_RAW_SESSION',
      sessionTokenHash: 'SECRET_VAL_SESSION_HASH',
      challengeToken: 'SECRET_VAL_CHALLENGE_TOKEN',
      'mfa-challenge-token': 'SECRET_VAL_MFA_CHALLENGE',
      accessToken: 'SECRET_VAL_ACCESS_TOKEN',
      refresh_token: 'SECRET_VAL_REFRESH_TOKEN',
      idToken: 'SECRET_VAL_ID_TOKEN',
      'auth-token': 'SECRET_VAL_AUTH_TOKEN',
      bearerToken: 'SECRET_VAL_BEARER_TOKEN',
      authorization: 'SECRET_VAL_AUTHORIZATION',
      cookie: 'SECRET_VAL_COOKIE',
      'set-cookie': 'SECRET_VAL_SET_COOKIE',
      csrfToken: 'SECRET_VAL_CSRF_TOKEN',
      csrf_token_hash: 'SECRET_VAL_CSRF_HASH',
      'x-csrf-token': 'SECRET_VAL_X_CSRF',
      recoveryCode: 'SECRET_VAL_RECOVERY_CODE',
      recovery_codes: ['SECRET_VAL_RECOVERY_ARR'],
      backupCode: 'SECRET_VAL_BACKUP_CODE',
      'backup-codes': ['SECRET_VAL_BACKUP_ARR'],
      encryptionKey: 'SECRET_VAL_ENCRYPTION_KEY',
      totp_encryption_key: 'SECRET_VAL_TOTP_KEY',
      totpEncryptionKeyPrevious: 'SECRET_VAL_TOTP_PREV_KEY',
      privateKey: 'SECRET_VAL_PRIVATE_KEY',
      signing_key: 'SECRET_VAL_SIGNING_KEY',
      'api-key': 'SECRET_VAL_API_KEY',
      'x-api-key': 'SECRET_VAL_X_API_KEY',
      clientSecret: 'SECRET_VAL_CLIENT_SECRET',
      jwt_secret: 'SECRET_VAL_JWT_SECRET',
      masterKey: 'SECRET_VAL_MASTER_KEY',
      app_master_key: 'SECRET_VAL_APP_MASTER_KEY',
      cardNumber: 'SECRET_VAL_CARD_NUMBER',
      cvv: 'SECRET_VAL_CVV',
      secret: 'SECRET_VAL_BARE_SECRET',
      token: 'SECRET_VAL_BARE_TOKEN',
      nested: {
        stage: 'nested_safe',
        passwordHash: 'SECRET_VAL_NESTED_HASH',
        'x-csrf-token': 'SECRET_VAL_NESTED_CSRF',
        totp_secret: 'SECRET_VAL_NESTED_TOTP',
      },
      events: [
        {
          reason: 'array_safe_1',
          tokenType: 'challenge',
          sessionToken: 'SECRET_VAL_ARR_SESSION',
          backupCodes: ['SECRET_VAL_ARR_BACKUP'],
        },
        {
          tokenCount: 9,
          private_key: 'SECRET_VAL_ARR_PRIVKEY',
        },
      ],
    };

    const originalSnapshotCopy = structuredClone(originalPayload);

    const ledgerRow = await appendAuditEvent(mockExecutor, {
      actorUserId: null,
      actorType: 'SYSTEM_INTERNAL',
      action: 'auth.audit_sanitisation_test',
      entityType: 'user',
      entityId: 'user-123',
      payloadSnapshot: originalPayload,
    });

    // 1. Caller's input object was NOT mutated
    expect(originalPayload).toEqual(originalSnapshotCopy);

    // 2. Shared appendAuditEvent sent serialized sanitised JSON before PostgreSQL hashing
    expect(capturedQueries).toHaveLength(1);
    const serializedSent = String(capturedQueries[0]!.values[5]);
    expect(serializedSent).not.toContain('SECRET_VAL_');
    expect(serializedSent).not.toContain('123456');
    expect(serializedSent).not.toContain('654321');
    expect(serializedSent).not.toContain('112233');

    const persisted = ledgerRow.payloadSnapshot;
    expect(serializedSent).toBe(JSON.stringify(persisted));

    // 3. Safe metadata is strictly preserved
    expect(persisted).toEqual({
      stage: 'mfa_totp',
      reason: 'audit_test',
      role: 'ADMIN',
      entityId: 'user-123',
      sessionId: 'sess-456',
      tokenType: 'bearer',
      tokenCount: 2,
      nested: {
        stage: 'nested_safe',
      },
      events: [
        {
          reason: 'array_safe_1',
          tokenType: 'challenge',
        },
        {
          tokenCount: 9,
        },
      ],
    });

    // 4. Hash calculated on the exact sanitised payload matches persisted row hash
    const recomputedPreimage = buildAuditPreimageBuffer({
      previousHash: AUDIT_GENESIS_PREVIOUS_HASH,
      actorUserId: null,
      actorType: 'SYSTEM_INTERNAL',
      action: 'auth.audit_sanitisation_test',
      entityType: 'user',
      entityId: 'user-123',
      payloadSnapshotText: serializedSent,
      ipAddressText: null,
      userAgent: null,
      occurredAtUtcIsoMicros: formatOccurredAtUtcMicros(fixedOccurredAt),
    });
    expect(ledgerRow.currentHash).toBe(computeAuditSha256Hex(recomputedPreimage));
  });

  it('keeps all D-03 deterministic audit vectors unchanged under sanitizeAuditPayload', () => {
    for (const vector of DETERMINISTIC_AUDIT_VECTORS) {
      expect(sanitizeAuditPayload(vector.payloadSnapshotObject)).toEqual(
        vector.payloadSnapshotObject
      );
    }
  });

  it('strips dynamic credential/secret suffix variants recursively while preserving allowlisted metadata', () => {
    const input = {
      userPassword: 'pw-1',
      oldPassword: 'pw-2',
      confirmPassword: 'pw-3',
      secretKey: 'sk-1',
      apiSecret: 'as-1',
      accessKey: 'ak-1',
      tokenType: 'bearer',
      tokenCount: 3,
      sessionId: 'sess-789',
      stage: 'mfa_setup',
      reason: 'breakglass_cli',
      role: 'OWNER',
      entityId: 'entity-1',
      msg: 'safe_vector_message',
      nested: {
        userPassword: 'nested-pw',
        old_password: 'nested-old-pw',
        confirm_password: 'nested-confirm-pw',
        secret_key: 'nested-sk',
        'api-secret': 'nested-as',
        access_key: 'nested-ak',
        tokenType: 'csrf',
        tokenCount: 1,
        sessionId: 'sess-nested',
        stage: 'verify',
        reason: 'unit_test',
        role: 'STAFF',
        entityId: 'entity-2',
      },
      items: [
        {
          userPassword: 'item-pw',
          secretKey: 'item-sk',
          tokenType: 'recovery',
          reason: 'item_safe',
        },
      ],
    };

    expect(sanitizeAuditPayload(input)).toEqual({
      tokenType: 'bearer',
      tokenCount: 3,
      sessionId: 'sess-789',
      stage: 'mfa_setup',
      reason: 'breakglass_cli',
      role: 'OWNER',
      entityId: 'entity-1',
      msg: 'safe_vector_message',
      nested: {
        tokenType: 'csrf',
        tokenCount: 1,
        sessionId: 'sess-nested',
        stage: 'verify',
        reason: 'unit_test',
        role: 'STAFF',
        entityId: 'entity-2',
      },
      items: [
        {
          tokenType: 'recovery',
          reason: 'item_safe',
        },
      ],
    });
  });
});
