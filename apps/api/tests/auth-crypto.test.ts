import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import {
  AUTH_AUDIT_EVENTS,
  normalizeEmail,
  PLATFORM_OWNER_CAPABILITIES,
  ROLE_CAPABILITIES,
} from '@hadeer/types';
import { resolveCapabilitiesForRoles } from '../src/auth/capabilities.js';
import {
  MFA_CHALLENGE_LIFETIME_SECONDS,
  SESSION_ABSOLUTE_LIFETIME_SECONDS,
  SESSION_IDLE_TIMEOUT_SECONDS,
} from '../src/auth/cookies.js';
import { createLogger, REDACT_PATHS } from '../src/logger.js';
import {
  decryptTotpSecret,
  decryptTotpSecretWithKeyRing,
  encryptTotpSecret,
  TotpDecryptionError,
} from '../src/security/encryption.js';
import {
  hashPassword,
  runDummyPasswordVerification,
  validatePasswordPolicy,
  verifyPassword,
} from '../src/security/password.js';
import {
  AUTH_RATE_LIMIT_POLICY,
  deriveRateLimitAdvisoryLockKey,
  deriveRateLimitBucketKey,
  getArgon2SemaphoreMetrics,
  LOGIN_MAX_ATTEMPTS_PER_EMAIL_IP,
  LOGIN_MAX_ATTEMPTS_PER_IP,
  MAX_CONCURRENT_ARGON2,
  resetArgon2SemaphoreStats,
  runWithArgon2Semaphore,
} from '../src/security/rate-limit.js';
import {
  constantTimeEqualHex,
  generateOpaqueToken,
  hashOpaqueToken,
} from '../src/security/tokens.js';
import {
  buildTotpProvisioningUri,
  decodeBase32,
  encodeBase32,
  generateTotpCode,
  generateTotpCodeForStep,
  generateTotpSecretBase32,
  getTotpTimeStep,
  verifyTotpCode,
} from '../src/security/totp.js';

describe('Batch C Auth Cryptography, TOTP, Email Normalization & Rate-Limit Keys', () => {
  it('exports all 8 AUTH_AUDIT_EVENTS constants including Batch C auth and p4_3 break-glass events', () => {
    assert.deepEqual(Object.values(AUTH_AUDIT_EVENTS), [
      'auth.login.succeeded',
      'auth.login.failed',
      'auth.totp.enabled',
      'auth.totp.disabled',
      'auth.session.revoked',
      'auth.breakglass.password_reset',
      'auth.breakglass.totp_disabled',
      'auth.breakglass.sessions_revoked',
    ]);
  });

  it('validates staff/owner credential password policy without echoing secrets', () => {
    assert.doesNotThrow(() => validatePasswordPolicy('Valid-Strong-Password#2026'));
    for (const bad of ['', '   ', 'short-11-ch', 'has\0nul-byte-1234', 'a'.repeat(1025)]) {
      assert.throws(
        () => validatePasswordPolicy(bad),
        (err: unknown) => err instanceof Error && (bad.length === 0 || !err.message.includes(bad))
      );
    }
  });

  it('normalizes emails with trim and lowercase only (no provider-specific dot/plus rewrites)', () => {
    assert.equal(
      normalizeEmail('   Author.Hadeer+Editorial@Gmail.COM  '),
      'author.hadeer+editorial@gmail.com'
    );
    assert.throws(() => normalizeEmail(''));
    assert.throws(() => normalizeEmail('not-an-email'));
    assert.throws(() => normalizeEmail(`${'a'.repeat(250)}@example.com`));
  });

  it('hashes and verifies passwords with Argon2id PHC format', async () => {
    const hash = await hashPassword('Correct-Horse-Battery-99!');
    assert.match(hash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);

    assert.equal(await verifyPassword('Correct-Horse-Battery-99!', hash), true);
    assert.equal(await verifyPassword('wrong-password', hash), false);
    assert.equal(await verifyPassword('', hash), false);
    assert.equal(await verifyPassword('anything', null), false);
    assert.equal(await verifyPassword('anything', '$bcrypt$invalid'), false);

    await assert.doesNotReject(() => runDummyPasswordVerification('probe-password'));
  });

  it('encrypts and decrypts TOTP secrets using versioned AES-256-GCM with unique IVs and tamper checks', () => {
    const key = Buffer.alloc(32, 0x42);
    const wrongKey = Buffer.alloc(32, 0x99);
    const secret = generateTotpSecretBase32();

    const encryptedA = encryptTotpSecret(secret, key);
    const encryptedB = encryptTotpSecret(secret, key);

    assert.ok(encryptedA.startsWith('v1:'));
    assert.notEqual(encryptedA, encryptedB);
    assert.equal(decryptTotpSecret(encryptedA, key), secret);
    assert.equal(decryptTotpSecret(encryptedB, key), secret);

    // Wrong key must reject
    assert.throws(() => decryptTotpSecret(encryptedA, wrongKey));

    // Tampered tag/ciphertext must reject
    const parts = encryptedA.split(':');
    assert.equal(parts.length, 4);
    const tamperedTag = Buffer.from(parts[2]!, 'base64');
    tamperedTag[0] = tamperedTag[0]! ^ 0xff;
    parts[2] = tamperedTag.toString('base64');
    assert.throws(() => decryptTotpSecret(parts.join(':'), key));

    // Unsupported version prefix or short key must reject
    assert.throws(() => decryptTotpSecret(`v2:${parts[1]}:${parts[2]}:${parts[3]}`, key));
    assert.throws(() => encryptTotpSecret(secret, Buffer.alloc(16, 1)));

    // Key ring fallback & error isolation (FIX 4)
    const rotatedOut = encryptTotpSecret(secret, wrongKey);
    assert.deepEqual(
      decryptTotpSecretWithKeyRing(encryptedA, { currentKey: key, previousKey: wrongKey }),
      { plaintext: secret, usedPreviousKey: false }
    );
    assert.deepEqual(
      decryptTotpSecretWithKeyRing(rotatedOut, { currentKey: key, previousKey: wrongKey }),
      { plaintext: secret, usedPreviousKey: true }
    );
    assert.throws(
      () => decryptTotpSecretWithKeyRing(rotatedOut, { currentKey: key }),
      (err: unknown) => err instanceof TotpDecryptionError
    );
  });

  it('reproduces all RFC 6238 Appendix B SHA-1 8-digit vectors and matching 6-digit truncation', () => {
    const rfcSecretBase32 = encodeBase32(Buffer.from('12345678901234567890', 'ascii'));
    assert.equal(decodeBase32(rfcSecretBase32).toString('ascii'), '12345678901234567890');

    const rfcVectors: Array<{ timeSeconds: number; expected8: string; expected6: string }> = [
      { timeSeconds: 59, expected8: '94287082', expected6: '287082' },
      { timeSeconds: 1111111109, expected8: '07081804', expected6: '081804' },
      { timeSeconds: 1111111111, expected8: '14050471', expected6: '050471' },
      { timeSeconds: 1234567890, expected8: '89005924', expected6: '005924' },
      { timeSeconds: 2000000000, expected8: '69279037', expected6: '279037' },
      { timeSeconds: 20000000000, expected8: '65353130', expected6: '353130' },
    ];

    for (const vec of rfcVectors) {
      const actual8 = generateTotpCode(rfcSecretBase32, vec.timeSeconds * 1000, 8);
      const actual6 = generateTotpCode(rfcSecretBase32, vec.timeSeconds * 1000);
      assert.equal(actual8, vec.expected8);
      assert.equal(actual6, vec.expected6);
      assert.equal(actual6, actual8.slice(-6));
    }

    const nowMs = 1_700_000_010_000;
    const currentStep = getTotpTimeStep(nowMs);
    const currentCode = generateTotpCodeForStep(rfcSecretBase32, currentStep);
    const prevCode = generateTotpCodeForStep(rfcSecretBase32, currentStep - 1n);
    const nextCode = generateTotpCodeForStep(rfcSecretBase32, currentStep + 1n);
    const staleCode = generateTotpCodeForStep(rfcSecretBase32, currentStep - 2n);

    assert.equal(verifyTotpCode(rfcSecretBase32, currentCode, nowMs), currentStep);
    assert.equal(verifyTotpCode(rfcSecretBase32, prevCode, nowMs), currentStep - 1n);
    assert.equal(verifyTotpCode(rfcSecretBase32, nextCode, nowMs), currentStep + 1n);
    assert.equal(verifyTotpCode(rfcSecretBase32, staleCode, nowMs), null);
    assert.equal(verifyTotpCode(rfcSecretBase32, '12ab56', nowMs), null);

    const uri = buildTotpProvisioningUri({
      issuer: 'Hadeer Literary Platform',
      accountName: 'author@hadeer.example',
      secretBase32: rfcSecretBase32,
    });
    assert.ok(
      uri.startsWith('otpauth://totp/Hadeer%20Literary%20Platform:author%40hadeer.example?')
    );
    assert.ok(uri.includes(`secret=${rfcSecretBase32}`));
    assert.ok(uri.includes('digits=6'));
    assert.ok(uri.includes('period=30'));
  });

  it('redacts provisioningUri and manualEntryKey fields and resolves static role capabilities', () => {
    for (const path of [
      'provisioningUri',
      '*.provisioningUri',
      'manualEntryKey',
      '*.manualEntryKey',
    ]) {
      assert.equal(REDACT_PATHS.includes(path), true);
    }

    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const log = createLogger({ destination: sink });
    log.info({
      provisioningUri: 'otpauth://totp/secret-uri-never-log',
      manualEntryKey: 'SECRETBASE32KEY',
      nested: {
        provisioningUri: 'otpauth://totp/nested-secret',
        manualEntryKey: 'NESTEDSECRET',
      },
    });
    const output = lines.join('');
    assert.equal(output.includes('secret-uri-never-log'), false);
    assert.equal(output.includes('SECRETBASE32KEY'), false);
    assert.equal(output.includes('nested-secret'), false);
    assert.equal(output.includes('NESTEDSECRET'), false);

    assert.deepEqual(resolveCapabilitiesForRoles(['READER'], true), PLATFORM_OWNER_CAPABILITIES);
    assert.deepEqual(resolveCapabilitiesForRoles(['READER'], false), ROLE_CAPABILITIES.READER);
    assert.ok(resolveCapabilitiesForRoles(['EDITOR'], false).includes('works:publish'));
  });

  it('derives random 32-byte opaque tokens, SHA-256 hashes, and signed 64-bit PostgreSQL advisory lock keys', () => {
    const t1 = generateOpaqueToken();
    const t2 = generateOpaqueToken();
    assert.match(t1, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(t1, t2);
    assert.match(hashOpaqueToken(t1), /^[0-9a-f]{64}$/);

    assert.equal(constantTimeEqualHex(hashOpaqueToken(t1), hashOpaqueToken(t1)), true);
    assert.equal(constantTimeEqualHex(hashOpaqueToken(t1), hashOpaqueToken(t2)), false);
    assert.equal(constantTimeEqualHex('abc', 'abcd'), false);

    assert.equal(AUTH_RATE_LIMIT_POLICY.login.maxFailedAttempts, 5);
    assert.equal(LOGIN_MAX_ATTEMPTS_PER_EMAIL_IP, 5);
    assert.equal(LOGIN_MAX_ATTEMPTS_PER_IP, 25);
    assert.equal(AUTH_RATE_LIMIT_POLICY.login_ip.maxFailedAttempts, 25);
    assert.equal(AUTH_RATE_LIMIT_POLICY.login.windowMinutes, 15);
    assert.equal(AUTH_RATE_LIMIT_POLICY.totp.maxFailedAttempts, 5);
    assert.equal(AUTH_RATE_LIMIT_POLICY.totp.windowMinutes, 15);
    assert.equal(SESSION_IDLE_TIMEOUT_SECONDS, 7200);
    assert.equal(SESSION_ABSOLUTE_LIFETIME_SECONDS, 43200);
    assert.equal(MFA_CHALLENGE_LIFETIME_SECONDS, 300);
    assert.equal(MAX_CONCURRENT_ARGON2, 4);

    const bucketLogin = deriveRateLimitBucketKey('login', 'user@example.com', '127.0.0.1');
    const bucketIp = deriveRateLimitBucketKey('login_ip', '', '127.0.0.1');
    const bucketTotp = deriveRateLimitBucketKey('totp', 'user@example.com', '127.0.0.1');
    assert.match(bucketLogin, /^[0-9a-f]{64}$/);
    assert.notEqual(bucketLogin, bucketIp);
    assert.notEqual(bucketLogin, bucketTotp);

    const lockKey = deriveRateLimitAdvisoryLockKey(bucketLogin);
    assert.equal(typeof lockKey, 'bigint');
    assert.ok(lockKey >= -(2n ** 63n) && lockKey <= 2n ** 63n - 1n);
    assert.equal(deriveRateLimitAdvisoryLockKey(bucketLogin), lockKey);
  });

  it('caps concurrent Argon2 operations at MAX_CONCURRENT_ARGON2 = 4 via semaphore (FIX 1)', async () => {
    resetArgon2SemaphoreStats();
    await Promise.all(
      Array.from({ length: 10 }, () =>
        runWithArgon2Semaphore(async () => {
          await new Promise((r) => setTimeout(r, 15));
        })
      )
    );
    const metrics = getArgon2SemaphoreMetrics();
    assert.equal(metrics.limit, 4);
    assert.equal(metrics.activeCount, 0);
    assert.ok(metrics.maxObservedCount > 1 && metrics.maxObservedCount <= 4);
  });
});
