/**
 * @file apps/api/src/security/encryption.ts
 * Versioned AES-256-GCM encryption/decryption for stored TOTP secrets (Batch C D3).
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION_PREFIX = 'v1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`TOTP encryption key must be exactly ${KEY_BYTES} bytes.`);
  }
}

function decodeStrictBase64Segment(value: string, expectedBytes?: number): Buffer {
  if (!/^[A-Za-z0-9+/=]+$/.test(value) || value.length === 0) {
    throw new Error('Invalid encrypted TOTP secret encoding.');
  }

  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error('Invalid canonical Base64 in encrypted TOTP secret.');
  }
  if (expectedBytes !== undefined && decoded.length !== expectedBytes) {
    throw new Error('Invalid segment length in encrypted TOTP secret.');
  }

  return decoded;
}

/**
 * Encrypts a plaintext TOTP secret using AES-256-GCM with a fresh 12-byte CSPRNG IV.
 * Canonical format: `v1:<base64-iv>:<base64-tag>:<base64-ciphertext>`.
 */
export function encryptTotpSecret(plaintext: string, key: Buffer): string {
  assertValidKey(key);
  if (plaintext.length === 0) {
    throw new Error('Plaintext TOTP secret must not be empty.');
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${VERSION_PREFIX}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypts and authenticates a versioned AES-256-GCM encrypted TOTP secret.
 */
export function decryptTotpSecret(storedPayload: string, key: Buffer): string {
  assertValidKey(key);

  const parts = storedPayload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error('Unsupported or malformed encrypted TOTP secret version format.');
  }

  const iv = decodeStrictBase64Segment(parts[1]!, IV_BYTES);
  const tag = decodeStrictBase64Segment(parts[2]!, AUTH_TAG_BYTES);
  const ciphertext = decodeStrictBase64Segment(parts[3]!);

  const decipher = createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(tag);

  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}
