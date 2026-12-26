import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { createApp } from '../src/app.js';
import { createLogger, REDACT_PATHS } from '../src/logger.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { createRequestLoggerMiddleware } from '../src/middleware/request-logger.js';

function createMemoryLogStream() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });

  return {
    stream,
    getRawOutput(): string {
      return lines.join('');
    },
    getEntries(): Array<Record<string, unknown>> {
      return lines
        .join('')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

async function withServer(expressApp: Express, fn: (baseUrl: string) => Promise<void>) {
  const server = await new Promise<ReturnType<Express['listen']>>((resolve) => {
    const started = expressApp.listen(0, '127.0.0.1', () => resolve(started));
  });

  try {
    const address = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

const TEST_TOTP_KEY = Buffer.alloc(32, 0x33);

describe('Pino Structured Logging, Redaction, Request ID & App Factory', () => {
  it('exposes explicit REDACT_PATHS covering auth headers, cookies, tokens, passwords, secrets, and emails', () => {
    const expectedRequired = [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["set-cookie"]',
      'res.headers["set-cookie"]',
      'req.headers["x-api-key"]',
      'authorization',
      'cookie',
      'password',
      '*.password',
      'passwordHash',
      '*.passwordHash',
      'token',
      '*.token',
      'accessToken',
      'refreshToken',
      '*.accessToken',
      '*.refreshToken',
      'secret',
      '*.secret',
      'totpSecret',
      '*.totpSecret',
      'email',
      '*.email',
      'emailAddress',
      '*.emailAddress',
    ];

    for (const path of expectedRequired) {
      assert.equal(REDACT_PATHS.includes(path), true, `Missing redact path: ${path}`);
    }
  });

  it('(a) redacts Authorization Bearer token and sensitive logger fields', async () => {
    const sink = createMemoryLogStream();
    const testLogger = createLogger({ destination: sink.stream });
    const testApp = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
      logger: testLogger,
    });
    const secretToken = 'super-sensitive-bearer-token-987654';

    testLogger.info({
      password: 'plain-password-1',
      nested: { totpSecret: 'JBSWY3DPEHPK3PXP', email: 'author@example.com' },
    });

    await withServer(testApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        headers: {
          authorization: `Bearer ${secretToken}`,
        },
      });
      assert.equal(res.status, 200);
    });

    const entries = sink.getEntries();
    const serializedAll = JSON.stringify(entries);
    assert.equal(serializedAll.includes(secretToken), false);
    assert.equal(serializedAll.includes('plain-password-1'), false);
    assert.equal(serializedAll.includes('JBSWY3DPEHPK3PXP'), false);
    assert.equal(serializedAll.includes('author@example.com'), false);
  });

  it('(b) emits one JSON log line with ISO-8601 time, top-level reqId, and echoed X-Request-ID for GET /api/v1/health', async () => {
    const sink = createMemoryLogStream();
    const testLogger = createLogger({ destination: sink.stream });
    const testApp = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
      logger: testLogger,
    });
    const inboundReqId = 'req-trace_2026:abc-01';

    await withServer(testApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        headers: {
          'x-request-id': inboundReqId,
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-request-id'), inboundReqId);
    });

    const entries = sink.getEntries();
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.equal(entry.reqId, inboundReqId);
    assert.equal(typeof entry.time, 'string');
    assert.match(entry.time as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('(c) rejects malformed X-Request-ID (spaces or >128 chars) and generates a fresh UUID', async () => {
    const sink = createMemoryLogStream();
    const testLogger = createLogger({ destination: sink.stream });
    const testApp = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
      logger: testLogger,
    });
    const withSpaces = 'invalid req id with spaces';
    const tooLong = 'a'.repeat(129);

    await withServer(testApp, async (baseUrl) => {
      const res1 = await fetch(`${baseUrl}/api/v1/health`, {
        headers: { 'x-request-id': withSpaces },
      });
      const echoed1 = res1.headers.get('x-request-id');
      assert.ok(echoed1);
      assert.notEqual(echoed1, withSpaces);
      assert.match(echoed1, /^[0-9a-f-]{36}$/i);

      const res2 = await fetch(`${baseUrl}/api/v1/does-not-exist`, {
        headers: { 'x-request-id': tooLong },
      });
      assert.equal(res2.status, 404);
      const echoed2 = res2.headers.get('x-request-id');
      assert.ok(echoed2);
      assert.notEqual(echoed2, tooLong);
      assert.match(echoed2, /^[0-9a-f-]{36}$/i);
    });

    const entries = sink.getEntries();
    assert.equal(entries.length, 2);

    const first = entries[0]!;
    assert.notEqual(first.reqId, withSpaces);
    assert.match(String(first.reqId), /^[0-9a-f-]{36}$/i);
    assert.equal((first.req as { id?: unknown }).id, first.reqId);

    const second = entries[1]!;
    assert.notEqual(second.reqId, tooLong);
    assert.match(String(second.reqId), /^[0-9a-f-]{36}$/i);
    assert.equal((second.req as { id?: unknown }).id, second.reqId);
  });

  it('configures CORS origin from createApp({ corsOrigin }) independently of process.env.CORS_ORIGIN', async () => {
    const originalCorsOrigin = process.env.CORS_ORIGIN;
    process.env.CORS_ORIGIN = 'https://different-env.example';

    try {
      const sink = createMemoryLogStream();
      const testLogger = createLogger({ destination: sink.stream });
      const customApp = createApp({
        corsOrigin: 'https://allowed.example',
        totpEncryptionKey: TEST_TOTP_KEY,
        secureCookies: false,
        trustProxy: false,
        logger: testLogger,
      });

      process.env.CORS_ORIGIN = 'https://mutated-later.example';

      await withServer(customApp, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/v1/health`, {
          headers: { origin: 'https://allowed.example' },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('access-control-allow-origin'), 'https://allowed.example');
      });
    } finally {
      if (originalCorsOrigin === undefined) {
        delete process.env.CORS_ORIGIN;
      } else {
        process.env.CORS_ORIGIN = originalCorsOrigin;
      }
    }
  });

  it('strips query strings and omits req.query for 200 responses carrying sensitive query params', async () => {
    const sink = createMemoryLogStream();
    const testLogger = createLogger({ destination: sink.stream });
    const testApp = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
      logger: testLogger,
    });

    const sensitiveParams = [
      'SECRET_TOKEN_111',
      'SECRET_ACCESS_222',
      'SECRET_REFRESH_333',
      'queryuser@example.com',
      'SECRET_PASSWORD_444',
      'ARBITRARY_SECRET_555',
    ];

    const queryString =
      'token=SECRET_TOKEN_111&accessToken=SECRET_ACCESS_222&refreshToken=SECRET_REFRESH_333' +
      '&email=queryuser%40example.com&password=SECRET_PASSWORD_444&custom=ARBITRARY_SECRET_555';

    await withServer(testApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/health?${queryString}`);
      assert.equal(res.status, 200);
    });

    const rawOutput = sink.getRawOutput();
    assert.equal(rawOutput.includes('/api/v1/health?'), false);
    assert.equal(rawOutput.includes('queryuser%40example.com'), false);
    for (const secret of sensitiveParams) {
      assert.equal(rawOutput.includes(secret), false, `Found leaked query value: ${secret}`);
    }

    const entries = sink.getEntries();
    assert.equal(entries.length, 1);
    const reqObj = entries[0]!.req as Record<string, unknown>;
    assert.equal(reqObj.url, '/api/v1/health');
    assert.equal(String(reqObj.url).includes('?'), false);
    assert.equal('query' in reqObj, false);
    assert.match(String(entries[0]!.msg), /^GET \/api\/v1\/health completed \(200\)$/);
  });

  it('strips query strings and omits req.query across 404 and 500 error responses', async () => {
    const sink = createMemoryLogStream();
    const testLogger = createLogger({ destination: sink.stream });

    const errorTestApp = express();
    errorTestApp.use(createRequestLoggerMiddleware(testLogger));
    errorTestApp.get('/boom', () => {
      throw new Error('boom-secret-message');
    });
    errorTestApp.use((_req, res) => {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
    });
    errorTestApp.use(errorHandler);

    await withServer(errorTestApp, async (baseUrl) => {
      const res404 = await fetch(
        `${baseUrl}/missing-path?token=SECRET_404_TOK&email=err404@example.com`
      );
      assert.equal(res404.status, 404);

      const res500 = await fetch(
        `${baseUrl}/boom?password=SECRET_500_PW&refreshToken=SECRET_500_REF`
      );
      assert.equal(res500.status, 500);
    });

    const rawOutput = sink.getRawOutput();
    for (const leaked of [
      '?',
      'SECRET_404_TOK',
      'err404@example.com',
      'SECRET_500_PW',
      'SECRET_500_REF',
      'boom-secret-message',
    ]) {
      assert.equal(rawOutput.includes(leaked), false, `Found leaked text in log stream: ${leaked}`);
    }

    const entries = sink.getEntries();
    assert.equal(entries.length, 3);

    const log404 = entries[0]!;
    assert.equal((log404.req as Record<string, unknown>).url, '/missing-path');
    assert.equal('query' in (log404.req as Record<string, unknown>), false);

    const reqLogs = entries.filter((entry) => typeof entry.req === 'object' && entry.req !== null);
    for (const reqLog of reqLogs) {
      const reqObj = reqLog.req as Record<string, unknown>;
      assert.equal('query' in reqObj, false);
      assert.equal(String(reqObj.url).includes('?'), false);
    }

    const log500Req = reqLogs.find(
      (entry) =>
        (entry.req as Record<string, unknown>).url === '/boom' &&
        /^GET \/boom failed with status 500$/.test(String(entry.msg))
    );
    assert.ok(log500Req);
    assert.equal(
      entries.some((entry) => String(entry.msg) === 'Unhandled internal server error'),
      true
    );
  });
});
