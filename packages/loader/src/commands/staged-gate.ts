import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

import type { Readable } from 'node:stream';

import type { PublishGate } from '../runtime/staged/publish.js';

/** The longest lease one line can grant. */
export const MAX_LEASE_MS = 60_000;
/** How long a fenced publish waits for its first lease before it gives up. */
export const FIRST_LEASE_WAIT_MS = 60_000;
/** Longest control line read from stdin. */
const MAX_LINE_BYTES = 1024;

export type StopReason = 'stop' | 'stdin_closed' | 'malformed' | 'lease_expired' | 'signal';

export interface PublishFence {
  /** Asked before each file or table starts. */
  gate: PublishGate;
  /** Start nothing more, for a reason of this process's own, such as a signal. */
  stop(reason: StopReason): void;
  /** Why units stopped starting, once they did. */
  readonly stopReason: StopReason | undefined;
  close(): void;
}

/**
 * The fence of `load publish --fence stdin`. A host that may lose the right to publish, such as a
 * runner whose server can refuse a stale attempt, grants leases on stdin, one JSON line each:
 *
 * - `{"type":"LEASE","ttl_ms":N}`: units may start for N ms (at most 60 s) from when the line
 *   arrives, on this process's monotonic clock. A lease only ever moves forward.
 * - `{"type":"STOP","reason":"..."}`: nothing starts again.
 *
 * End of stdin, a malformed line, or a lapsed lease stops new units too, so a host that hangs or
 * dies cannot leave a publish starting units on its own. Units already started run to their end.
 */
export function createStdinFence(
  input: Readable,
  options: { now?: () => number; firstLeaseWaitMs?: number } = {}
): PublishFence {
  const now = options.now ?? (() => performance.now());
  const firstLeaseWaitMs = options.firstLeaseWaitMs ?? FIRST_LEASE_WAIT_MS;
  let expiresAt = -Infinity;
  let leased = false;
  let stopReason: StopReason | undefined;
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const waiter of waiters) waiter();
    waiters.clear();
  };
  const stop = (reason: StopReason): void => {
    stopReason ??= reason;
    wake();
  };

  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (stopReason !== undefined) return;
    let message: { type?: unknown; ttl_ms?: unknown };
    try {
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error('too long');
      message = JSON.parse(line) as typeof message;
    } catch {
      stop('malformed');
      return;
    }
    if (message.type === 'STOP') {
      stop('stop');
    } else if (
      message.type === 'LEASE' &&
      typeof message.ttl_ms === 'number' &&
      Number.isFinite(message.ttl_ms) &&
      message.ttl_ms >= 0
    ) {
      expiresAt = Math.max(expiresAt, now() + Math.min(message.ttl_ms, MAX_LEASE_MS));
      leased = true;
      wake();
    } else {
      stop('malformed');
    }
  });
  lines.on('close', () => stop('stdin_closed'));

  const gate: PublishGate = async () => {
    if (!leased && stopReason === undefined) {
      // The first lease may still be on its way when the first lane asks.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, firstLeaseWaitMs);
        function done(): void {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        }
        waiters.add(done);
      });
    }
    if (stopReason !== undefined) return false;
    if (now() < expiresAt) return true;
    stop('lease_expired');
    return false;
  };

  return {
    gate,
    stop,
    get stopReason() {
      return stopReason;
    },
    close: () => {
      lines.close();
    },
  };
}
