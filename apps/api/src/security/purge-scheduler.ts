/**
 * @file apps/api/src/security/purge-scheduler.ts
 * Single-process non-overlapping periodic authentication retention scheduler (F2).
 */

import { purgeExpiredAuthRecords, type AuthPurgeCounts } from '@hadeer/db';
import { logger, serializeSafeError, type Logger } from '../logger.js';

export interface AuthPurgeSchedulerOptions {
  readonly intervalMs: number;
  readonly logger?: Logger;
  readonly runPurge?: () => Promise<AuthPurgeCounts>;
}

export interface AuthPurgeSchedulerHandle {
  readonly active: boolean;
  readonly intervalMs: number;
  stop: () => void;
  triggerNow: () => Promise<AuthPurgeCounts | null>;
}

/**
 * Starts the periodic authentication retention timer when `intervalMs > 0`.
 * Value `0` disables scheduling without creating any timer.
 * Uses `.unref()` so the timer never blocks process exit on its own, guards against
 * overlapping runs, and clears the interval cleanly on `stop()`.
 */
export function startAuthPurgeScheduler(
  options: AuthPurgeSchedulerOptions
): AuthPurgeSchedulerHandle {
  const { intervalMs } = options;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
    throw new Error('Auth purge scheduler intervalMs must be a non-negative safe integer.');
  }

  const log = options.logger ?? logger;
  const runPurge = options.runPurge ?? (() => purgeExpiredAuthRecords());

  if (intervalMs === 0) {
    return {
      active: false,
      intervalMs: 0,
      stop: () => {},
      triggerNow: async () => null,
    };
  }

  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const runTick = async (): Promise<AuthPurgeCounts | null> => {
    if (stopped || inFlight) {
      return null;
    }

    inFlight = true;
    try {
      const counts = await runPurge();
      log.info(
        {
          event: 'auth_purge_completed',
          deletedSessions: counts.deletedSessions,
          deletedMfaChallenges: counts.deletedMfaChallenges,
          deletedRateLimitAttempts: counts.deletedRateLimitAttempts,
        },
        'Authentication retention purge completed'
      );
      return counts;
    } catch (err) {
      log.error(
        {
          event: 'auth_purge_failed',
          err: serializeSafeError(err),
        },
        'Authentication retention purge failed'
      );
      return null;
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(() => {
    void runTick();
  }, intervalMs);

  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    const maybeUnref = (timer as { unref?: unknown }).unref;
    if (typeof maybeUnref === 'function') {
      (maybeUnref as () => void).call(timer);
    }
  }

  return {
    active: true,
    intervalMs,
    stop: () => {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    triggerNow: runTick,
  };
}
