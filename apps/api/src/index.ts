import type { Server } from 'node:http';
import { closeDb, setPoolErrorLogger } from '@hadeer/db';
import { loadEnv, validateBootEnv } from './config/env.js';
import { logger } from './logger.js';
import { startAuditVerifyScheduler } from './security/audit-verify-scheduler.js';
import { startAuthPurgeScheduler } from './security/purge-scheduler.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownLifecycleDeps {
  server: Pick<Server, 'close' | 'closeAllConnections'> & {
    closeIdleConnections?: () => void;
  };
  closeDatabase: () => Promise<void>;
  stopPurgeScheduler?: () => void;
  stopAuditVerifyScheduler?: () => void;
  exit: (code: number) => void;
  timeoutMs?: number;
  log?: (message: string) => void;
  logError?: (message: string) => void;
}

function sanitizeSensitiveText(message: string): string {
  return message
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(password|secret|token)=([^\s,;]+)/gi, '$1=[REDACTED]');
}

export function formatSafeError(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${sanitizeSensitiveText(err.message)}`;
  }
  return 'Unknown non-Error failure';
}

export function createShutdownHandler(deps: ShutdownLifecycleDeps) {
  let shuttingDown = false;
  let exitCode = 0;
  let timedOut = false;
  const timeoutMs = deps.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const log = deps.log ?? ((message: string) => logger.info(message));
  const logError = deps.logError ?? ((message: string) => logger.error(message));

  const closeServer = (): Promise<void> =>
    new Promise((resolve, reject) => {
      deps.server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      deps.server.closeIdleConnections?.();
    });

  return async (reason: string, fatalError?: unknown): Promise<void> => {
    const isFatal = fatalError !== undefined;
    if (isFatal) {
      exitCode = 1;
      logError(`[API] Fatal error (${reason}): ${formatSafeError(fatalError)}`);
    }

    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    if (!isFatal) {
      log(`[API] Received ${reason}. Starting graceful shutdown...`);
    }

    deps.stopPurgeScheduler?.();
    deps.stopAuditVerifyScheduler?.();

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      logError(`[API] Shutdown timed out after ${timeoutMs}ms. Forcing exit.`);
      deps.server.closeAllConnections();
      deps.exit(1);
    }, timeoutMs);
    timeoutHandle.unref?.();

    let cleanupFailed = false;
    try {
      await closeServer();
      deps.server.closeAllConnections();
    } catch (serverErr) {
      cleanupFailed = true;
      exitCode = 1;
      logError(`[API] Error closing HTTP server: ${formatSafeError(serverErr)}`);
    }

    try {
      await deps.closeDatabase();
    } catch (dbErr) {
      cleanupFailed = true;
      exitCode = 1;
      logError(`[API] Error closing database pools: ${formatSafeError(dbErr)}`);
    } finally {
      clearTimeout(timeoutHandle);
    }

    if (!isFatal && !cleanupFailed && !timedOut) {
      log('[API] Graceful shutdown completed.');
    }

    if (!timedOut) {
      deps.exit(exitCode);
    }
  };
}

export async function startServer(): Promise<Server> {
  loadEnv();

  let envConfig;
  try {
    envConfig = validateBootEnv();
  } catch (err) {
    logger.error(`[API] Startup environment validation failed: ${formatSafeError(err)}`);
    process.exit(1);
  }

  setPoolErrorLogger((fields, message) => {
    logger.error(fields, message);
  });

  // Import app after loadEnv() + validateBootEnv() so env configuration is already resolved.
  const { createApp } = await import('./app.js');
  const app = createApp({
    corsOrigin: envConfig.corsOrigin,
    logger,
    totpEncryptionKey: envConfig.totpEncryptionKey,
    totpEncryptionKeyPrevious: envConfig.totpEncryptionKeyPrevious,
    secureCookies: envConfig.secureCookies,
    trustProxy: envConfig.trustProxy,
  });

  const server = app.listen(envConfig.port, () => {
    logger.info(`[API] Server initialized and listening on http://localhost:${envConfig.port}`);
    logger.info(`[API] Health check available at http://localhost:${envConfig.port}/api/v1/health`);
  });

  const purgeScheduler = startAuthPurgeScheduler({
    intervalMs: envConfig.authPurgeIntervalMs,
    logger,
  });

  const auditVerifyScheduler = startAuditVerifyScheduler({
    intervalMs: envConfig.auditVerifyIntervalMs,
    logger,
  });

  const shutdown = createShutdownHandler({
    server,
    closeDatabase: closeDb,
    stopPurgeScheduler: () => purgeScheduler.stop(),
    stopAuditVerifyScheduler: () => auditVerifyScheduler.stop(),
    exit: (code) => process.exit(code),
  });

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('unhandledRejection', (reason) => {
    void shutdown('unhandledRejection', reason);
  });
  process.on('uncaughtException', (err) => {
    void shutdown('uncaughtException', err);
  });

  return server;
}

if (require.main === module) {
  void startServer();
}
