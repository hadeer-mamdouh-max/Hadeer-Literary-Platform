/**
 * @file apps/api/src/security/totp.ts
 * RFC 6238 / RFC 4226 6-digit SHA-1 TOTP generation and constant-time verification.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const DEFAULT_SECRET_BYTES = 20;
const DEFAULT_WINDOW_STEPS = 1;

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f]!;
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  }

  return output;
}

export function decodeBase32(secret: string): Buffer {
  const normalized = secret
    .replace(/[\s-]+/g, '')
    .replace(/=+$/g, '')
    .toUpperCase();
  if (normalized.length === 0) {
    throw new Error('Invalid Base32 secret.');
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const ch of normalized) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid Base32 character.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

export function generateTotpSecretBase32(): string {
  return encodeBase32(randomBytes(DEFAULT_SECRET_BYTES));
}

export function getTotpTimeStep(timestampMs: number = Date.now()): bigint {
  return BigInt(Math.floor(timestampMs / 1000 / TOTP_STEP_SECONDS));
}

export function generateTotpCodeForStep(
  secretBase32: string,
  step: bigint,
  digits: number = TOTP_DIGITS
): string {
  const key = decodeBase32(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(step, 0);

  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const otp = binary % 10 ** digits;
  return String(otp).padStart(digits, '0');
}

export function generateTotpCode(
  secretBase32: string,
  timestampMs: number = Date.now(),
  digits: number = TOTP_DIGITS
): string {
  return generateTotpCodeForStep(secretBase32, getTotpTimeStep(timestampMs), digits);
}

export function buildTotpProvisioningUri(options: {
  issuer: string;
  accountName: string;
  secretBase32: string;
}): string {
  const encodedIssuer = encodeURIComponent(options.issuer);
  const encodedAccount = encodeURIComponent(options.accountName);
  const params = new URLSearchParams({
    secret: options.secretBase32,
    issuer: options.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${encodedIssuer}:${encodedAccount}?${params.toString()}`;
}

/**
 * Verifies a 6-digit TOTP code across `[-windowSteps, +windowSteps]` around `timestampMs`.
 * Returns the matched `bigint` step on success (for replay tracking), or `null` if invalid/expired.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  timestampMs: number = Date.now(),
  windowSteps: number = DEFAULT_WINDOW_STEPS
): bigint | null {
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) {
    return null;
  }

  const candidateBuf = Buffer.from(normalizedCode, 'ascii');
  const currentStep = getTotpTimeStep(timestampMs);
  let matchedStep: bigint | null = null;

  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + BigInt(delta);
    if (step < 0n) {
      continue;
    }
    const expectedBuf = Buffer.from(generateTotpCodeForStep(secretBase32, step), 'ascii');
    if (timingSafeEqual(candidateBuf, expectedBuf) && matchedStep === null) {
      matchedStep = step;
    }
  }

  return matchedStep;
}
