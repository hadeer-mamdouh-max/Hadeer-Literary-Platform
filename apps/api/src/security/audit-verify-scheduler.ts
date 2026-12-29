/**
 * @file apps/api/src/security/audit-verify-scheduler.ts
 * Periodic read-only internal audit hash-chain verification scheduler (AIR-04).
 * Follows the exact single-process timer lifecycle pattern of `purge-scheduler.ts`.
 */

import { getPool, verifyAuditLedgerInternal, type AuditVerifyResult } from '@hadeer/db';
import { logger, serializeSafeError, type Logger } from '../logger.js';

export interface AuditVerifySchedulerOptions {
  readonly intervalMs: number;
  readonly logger?: Logger;
  readonly runVerify?: () => Promise<AuditVerifyResult>;
}

export interface AuditVerifySchedulerHandle {
  readonly active: boolean;
  readonly intervalMs: number;
  stop: () => void;
  triggerNow: () => Promise<AuditVerifyResult | null>;
}

/**
 * Starts the periodic audit verification timer when `intervalMs > 0`.
 * Value `0` disables scheduling without creating any timer.
 * Uses `.unref()`, prevents overlapping verification runs, emits loud `fatal`/`error` diagnostics
 * on tamper detection or verifier failure, and clears the interval cleanly on `stop()`.
 */
export function startAuditVerifyScheduler(
  options: AuditVerifySchedulerOptions
): AuditVerifySchedulerHandle {
  const { intervalMs } = options;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
    throw new Error('Audit verification scheduler intervalMs must be a non-negative safe integer.');
  }

  const log = options.logger ?? logger;
  const runVerify = options.runVerify ?? (() => verifyAuditLedgerInternal(getPool()));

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

  const runTick = async (): Promise<AuditVerifyResult | null> => {
    if (stopped || inFlight) {
      return null;
    }

    inFlight = true;
    try {
      const result = await runVerify();
      if (!result.isValid) {
        log.fatal(
          {
            event: 'audit_verify_tamper_detected',
            isValid: false,
            checkedCount: result.checkedCount.toString(),
            firstSequence: result.firstSequence?.toString() ?? null,
            lastSequence: result.lastSequence?.toString() ?? null,
            brokenSequence: result.brokenSequence?.toString() ?? null,
            headHash: result.headHash,
            failureReason: result.failureReason ?? 'Hash-chain verification failed',
          },
          'CRITICAL: Audit ledger integrity verification failed'
        );
        return result;
      }

      log.info(
        {
          event: 'audit_verify_completed',
          isValid: true,
          checkedCount: result.checkedCount.toString(),
          firstSequence: result.firstSequence?.toString() ?? null,
          lastSequence: result.lastSequence?.toString() ?? null,
          headHash: result.headHash,
        },
        'Audit ledger verification completed'
      );
      return result;
    } catch (err) {
      log.error(
        {
          event: 'audit_verify_failed',
          err: serializeSafeError(err),
        },
        'Audit ledger verification failed to execute'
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
