/**
 * @file apps/api/src/security/password.ts
 * Argon2id password hashing and constant-time PHC verification backed by Node.js `node:crypto`.
 */

import * as crypto from 'node:crypto';
import { promisify } from 'node:util';

interface NativeArgon2Params {
  message: string | Buffer;
  nonce: Buffer;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
}

type NativeArgon2Fn = (
  algorithm: 'argon2id',
  params: NativeArgon2Params,
  callback: (err: Error | null, derivedKey: Buffer) => void
) => void;

const argon2Callback = (crypto as unknown as { argon2?: NativeArgon2Fn }).argon2;

function runArgon2Async(params: NativeArgon2Params): Promise<Buffer> {
  if (typeof argon2Callback !== 'function') {
    throw new Error('Node.js crypto.argon2 is required for Argon2id password hashing.');
  }
  const fn = promisify(argon2Callback);
  return fn('argon2id', params);
}

const DEFAULT_MEMORY_KIB = 65536;
const DEFAULT_PASSES = 3;
const DEFAULT_PARALLELISM = 1;
const SALT_BYTES = 16;
const TAG_BYTES = 32;

const MAX_MEMORY_KIB = 262144;
const MAX_PASSES = 10;
const MAX_PARALLELISM = 8;

const PHC_RE = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function stripBase64Padding(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

function decodeUnpaddedBase64(input: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]+$/.test(input)) {
    return null;
  }
  const mod = input.length % 4;
  if (mod === 1) {
    return null;
  }
  const padded = mod === 0 ? input : input + '='.repeat(4 - mod);
  const decoded = Buffer.from(padded, 'base64');
  if (stripBase64Padding(decoded) !== input) {
    return null;
  }
  return decoded;
}

export async function hashPassword(plaintext: string): Promise<string> {
  if (plaintext.length === 0) {
    throw new Error('Password must not be empty.');
  }

  const salt = crypto.randomBytes(SALT_BYTES);
  const digest = await runArgon2Async({
    message: Buffer.from(plaintext, 'utf8'),
    nonce: salt,
    memory: DEFAULT_MEMORY_KIB,
    passes: DEFAULT_PASSES,
    parallelism: DEFAULT_PARALLELISM,
    tagLength: TAG_BYTES,
  });

  return `$argon2id$v=19$m=${DEFAULT_MEMORY_KIB},t=${DEFAULT_PASSES},p=${DEFAULT_PARALLELISM}$${stripBase64Padding(salt)}$${stripBase64Padding(digest)}`;
}

export async function verifyPassword(
  plaintext: string,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!storedHash || plaintext.length === 0) {
    return false;
  }

  const match = PHC_RE.exec(storedHash);
  if (!match) {
    return false;
  }

  const memory = Number(match[1]);
  const passes = Number(match[2]);
  const parallelism = Number(match[3]);
  const salt = decodeUnpaddedBase64(match[4]!);
  const expectedTag = decodeUnpaddedBase64(match[5]!);

  if (
    !salt ||
    !expectedTag ||
    salt.length < 8 ||
    expectedTag.length < 16 ||
    !Number.isSafeInteger(memory) ||
    !Number.isSafeInteger(passes) ||
    !Number.isSafeInteger(parallelism) ||
    memory < 1024 ||
    memory > MAX_MEMORY_KIB ||
    passes < 1 ||
    passes > MAX_PASSES ||
    parallelism < 1 ||
    parallelism > MAX_PARALLELISM
  ) {
    return false;
  }

  const derived = await runArgon2Async({
    message: Buffer.from(plaintext, 'utf8'),
    nonce: salt,
    memory,
    passes,
    parallelism,
    tagLength: expectedTag.length,
  });

  if (derived.length !== expectedTag.length) {
    return false;
  }

  return crypto.timingSafeEqual(derived, expectedTag);
}

// Precomputed fixed dummy salt/tag parameters to equalize verification timing when no user exists.
const DUMMY_SALT = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');

export async function runDummyPasswordVerification(plaintext: string): Promise<void> {
  await runArgon2Async({
    message: Buffer.from(plaintext.length > 0 ? plaintext : 'dummy-password', 'utf8'),
    nonce: DUMMY_SALT,
    memory: DEFAULT_MEMORY_KIB,
    passes: DEFAULT_PASSES,
    parallelism: DEFAULT_PARALLELISM,
    tagLength: TAG_BYTES,
  });
}

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;

/**
 * Validates newly provisioned or reset staff/owner passwords before hashing.
 * Never includes the plaintext password in thrown errors.
 */
export function validatePasswordPolicy(plaintext: string): void {
  if (typeof plaintext !== 'string' || plaintext.trim().length === 0) {
    throw new Error('Password must not be empty or whitespace-only.');
  }

  if (plaintext.includes('\0')) {
    throw new Error('Password must not contain NUL bytes.');
  }

  if (plaintext.length < MIN_PASSWORD_LENGTH || plaintext.length > MAX_PASSWORD_LENGTH) {
    throw new Error(
      `Password length must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`
    );
  }
}

export const passwordVerifier = {
  hashPassword,
  verifyPassword,
  runDummyPasswordVerification,
  validatePasswordPolicy,
};
