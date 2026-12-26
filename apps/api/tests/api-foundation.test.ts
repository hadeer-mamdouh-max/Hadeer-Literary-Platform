import { after, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import express, { type Request, type Response } from 'express';
import type { AddressInfo } from 'node:net';
import type { ApiErrorResponse, HealthResponse } from '@hadeer/types';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { AppError } from '../src/errors/app-error.js';
import { createLogger } from '../src/logger.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { createRequestLoggerMiddleware } from '../src/middleware/request-logger.js';
import {
  requestContextMiddleware,
  type RequestContext,
} from '../src/middleware/request-context.js';
import { getValidated, validateRequest } from '../src/validation/validate.js';

async function withServer(
  expressApp: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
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

function buildTestApp(): express.Express {
  return createApp({
    corsOrigin: 'http://localhost:3000',
    totpEncryptionKey: TEST_TOTP_KEY,
    secureCookies: false,
    trustProxy: false,
  });
}

describe('API Foundation & Migrated Health Endpoint', () => {
  after(() => {
    mock.restoreAll();
  });

  it('requires explicit validated options in createApp without module-level defaults (F7)', () => {
    assert.throws(() => createApp(undefined as never), /CreateAppOptions/i);
    assert.throws(
      () =>
        createApp({
          corsOrigin: '',
          totpEncryptionKey: TEST_TOTP_KEY,
          secureCookies: false,
          trustProxy: false,
        }),
      /corsOrigin/i
    );
  });

  it('preserves GET /api/v1/health status 200 and { status: "ok" } payload', async () => {
    await withServer(buildTestApp(), async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      const body = (await res.json()) as HealthResponse;
      const expected: HealthResponse = { status: 'ok' };
      assert.deepEqual(body, expected);
    });
  });

  it('returns HTTP 400 with standardized ApiErrorResponse for malformed JSON without leaking parser details', async () => {
    await withServer(buildTestApp(), async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"broken": ',
      });

      assert.equal(res.status, 400);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      const body = (await res.json()) as ApiErrorResponse;
      const expected: ApiErrorResponse = {
        error: {
          code: 'INVALID_JSON',
          message: 'Malformed JSON request body.',
        },
      };
      assert.deepEqual(body, expected);

      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes('SyntaxError'), false);
      assert.equal(serialized.includes('Unexpected'), false);
      assert.equal(serialized.includes('broken'), false);
    });
  });

  it('returns HTTP 413 with PAYLOAD_TOO_LARGE when request body exceeds configured body-parser limit', async () => {
    await withServer(buildTestApp(), async (baseUrl) => {
      const oversizedPayload = JSON.stringify({ data: 'a'.repeat(150 * 1024) });
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedPayload,
      });

      assert.equal(res.status, 413);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      const body = (await res.json()) as ApiErrorResponse;
      const expected: ApiErrorResponse = {
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request body is too large.',
        },
      };
      assert.deepEqual(body, expected);
    });
  });

  it('attaches isolated per-request RequestContext with principal null and empty capabilities', async () => {
    const seenContexts: RequestContext[] = [];
    const testApp = express();
    testApp.use(requestContextMiddleware);
    testApp.get('/ctx', (req: Request, res: Response) => {
      seenContexts.push(req.context);
      res.status(200).json(req.context);
    });
    testApp.use(errorHandler);

    await withServer(testApp, async (baseUrl) => {
      const first = await fetch(`${baseUrl}/ctx`);
      const second = await fetch(`${baseUrl}/ctx`);
      assert.deepEqual(await first.json(), { principal: null, capabilities: [] });
      assert.deepEqual(await second.json(), { principal: null, capabilities: [] });
    });

    assert.equal(seenContexts.length, 2);
    assert.notEqual(seenContexts[0], seenContexts[1]);
    assert.notEqual(seenContexts[0]?.capabilities, seenContexts[1]?.capabilities);
  });

  it('returns HTTP 404 with NOT_FOUND ApiErrorResponse for unmatched routes', async () => {
    await withServer(buildTestApp(), async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/does-not-exist`);
      assert.equal(res.status, 404);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      const body = (await res.json()) as ApiErrorResponse;
      assert.deepEqual(body, {
        error: {
          code: 'NOT_FOUND',
          message: 'Route not found.',
        },
      });
    });
  });

  it('validates body, params, and query via Zod safeParse and formats all errors as ApiErrorResponse', async () => {
    const loggedChunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        loggedChunks.push(chunk.toString('utf8'));
        callback();
      },
    });
    const testLogger = createLogger({ destination: logStream });

    const testApp = express();
    testApp.use(createRequestLoggerMiddleware(testLogger));
    testApp.use(express.json());
    testApp.use(requestContextMiddleware);

    const itemSchemas = {
      params: z.object({ id: z.string().uuid() }),
      query: z.object({ include: z.enum(['meta']).optional() }),
      body: z.object({ title: z.string().min(1) }),
    };

    testApp.post('/items/:id', validateRequest(itemSchemas), (req: Request, res: Response) => {
      const { params, query, body } = getValidated(req, itemSchemas);
      const titleLength: number = body.title.length;
      res.status(200).json({
        params: { id: params.id },
        query: query.include !== undefined ? { include: query.include } : {},
        body: { title: body.title },
        titleLength,
      });
    });

    testApp.get('/app-error', () => {
      throw new AppError('FORBIDDEN', 403, 'Access denied.');
    });

    testApp.get('/unexpected-error', () => {
      throw new Error('secret connection string leaked');
    });

    testApp.use(errorHandler);

    await withServer(testApp, async (baseUrl) => {
      const validRes = await fetch(
        `${baseUrl}/items/11111111-1111-4111-8111-111111111111?include=meta`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Essay' }),
        }
      );
      assert.equal(validRes.status, 200);
      assert.deepEqual(await validRes.json(), {
        params: { id: '11111111-1111-4111-8111-111111111111' },
        query: { include: 'meta' },
        body: { title: 'Essay' },
        titleLength: 5,
      });

      const invalidRes = await fetch(`${baseUrl}/items/not-a-uuid?include=bad`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '' }),
      });
      assert.equal(invalidRes.status, 400);
      const invalidJson = (await invalidRes.json()) as ApiErrorResponse;
      assert.equal(invalidJson.error.code, 'VALIDATION_ERROR');
      assert.equal(invalidJson.error.message, 'Request validation failed.');
      const details = invalidJson.error.details as { issues: Array<{ target: string }> };
      assert.deepEqual(
        details.issues.map((i) => i.target),
        ['params', 'query', 'body']
      );

      const appErrRes = await fetch(`${baseUrl}/app-error`);
      assert.equal(appErrRes.status, 403);
      const expectedAppErr: ApiErrorResponse = {
        error: { code: 'FORBIDDEN', message: 'Access denied.' },
      };
      assert.deepEqual((await appErrRes.json()) as ApiErrorResponse, expectedAppErr);

      const unexpectedRes = await fetch(`${baseUrl}/unexpected-error`);
      assert.equal(unexpectedRes.status, 500);
      const unexpectedJson = (await unexpectedRes.json()) as ApiErrorResponse;
      const expectedUnexpected: ApiErrorResponse = {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected error occurred.',
        },
      };
      assert.deepEqual(unexpectedJson, expectedUnexpected);
      assert.equal(JSON.stringify(unexpectedJson).includes('secret'), false);
    });

    const logLines = loggedChunks
      .join('')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const combinedLogText = JSON.stringify(logLines);
    assert.equal(combinedLogText.includes('secret connection string leaked'), false);
    assert.equal(combinedLogText.includes('api-foundation.test.ts'), false);

    const errorLogEntry = logLines.find(
      (entry) =>
        typeof entry.err === 'object' &&
        entry.err !== null &&
        (entry.err as { name?: unknown }).name === 'Error'
    );
    assert.ok(errorLogEntry);
    const errObj = errorLogEntry.err as Record<string, unknown>;
    assert.equal(errObj.name, 'Error');
    assert.equal('message' in errObj, false);
    assert.equal('stack' in errObj, false);
  });
});
