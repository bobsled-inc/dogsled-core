import type { AgentAssignmentValidationOptions } from './assignment.js';
import { isCancellationError, throwIfCancelled } from '@bobsled-inc/connections';
import {
  AgenticCursorConflict,
  type AgenticCursorKey,
  type AgenticCursorStore,
  type AgenticCursorValues,
} from './cursor.js';
import {
  AgenticStateError,
  digestAgenticState,
  type AgenticStateStore,
  type AgenticCheckpointCommand,
} from './state.js';
import { validateAgenticReceipt } from './checkpoint-receipt.js';
import { parseVerifiedCheckpointWithin } from './checkpoint-verified.js';
import { agenticCheckpointLimits, resolveAgenticStoreLimits } from './store-limits.js';

/** Retire the old checkpoint before changing the shared cursor owner. A crash between
 * these writes leaves a retired owner that a later start can safely replace. */
export async function beginAgenticCursor(
  cursors: AgenticCursorStore,
  states: AgenticStateStore,
  key: AgenticCursorKey,
  signature: string,
  runId: string,
  allowTakeover: boolean,
  signal?: AbortSignal,
  validation?: AgentAssignmentValidationOptions
): Promise<AgenticCursorValues> {
  let previousRunId: string;
  try {
    return await cursors.begin(key, signature, runId);
  } catch (error) {
    if (!(error instanceof AgenticCursorConflict) || !allowTakeover) throw error;
    previousRunId = error.activeRun;
  }
  if (!cursors.supersede) throw new AgenticStateError('takeover_unsupported');
  throwIfCancelled(signal);
  const previousKey = { scope: key.scope, model: key.model, id: previousRunId };
  // Acquisition must exclude a live coordinator, including its publication work.
  const acquisition = validation
    ? states.acquire(previousKey, validation)
    : states.acquire(previousKey);
  const session = await acquisition.catch((error: unknown) => {
    if (isCancellationError(error, signal)) throw error;
    throw new AgenticStateError('takeover_blocked');
  });
  try {
    throwIfCancelled(signal);
    const raw = await session.read();
    if (!raw) {
      if (!states.expiresRuns) throw new AgenticStateError('missing');
      // Retention never removes a run with a publication, so there is nothing to retire.
      throwIfCancelled(signal);
      return await cursors.supersede(key, signature, previousRunId, runId);
    }
    // The old run may be as large as its storage holds, which can be more than the store says.
    const limits = agenticCheckpointLimits(
      resolveAgenticStoreLimits(session.limits ? session : states)
    );
    const previous = parseVerifiedCheckpointWithin(raw, limits, validation);
    if (
      digestAgenticState(previous.key) !== digestAgenticState(previousKey) ||
      (previous.definition as { target?: unknown }).target !== key.target
    ) {
      throw new AgenticStateError('conflict');
    }
    // A commit may have reached the warehouse even if its reply was lost. Never
    // replace that run: its receipt and cursor must first be reconciled by resume.
    if (previous.publication !== 'pending') throw new AgenticStateError('publication_pending');
    if (!previous.superseded) {
      const command: AgenticCheckpointCommand = {
        type: 'supersede',
        operation_id: 'supersede',
        expected_revision: previous.revision,
      };
      const requestedAt = Date.now();
      try {
        validateAgenticReceipt(
          await session.checkpoint(command),
          previous,
          command,
          requestedAt,
          limits,
          validation
        );
      } catch {
        // A lost reply is not a reason to undo or skip retirement.
        validateAgenticReceipt(
          await session.read(),
          previous,
          command,
          requestedAt,
          limits,
          validation
        );
      }
    }
    throwIfCancelled(signal);
    return await cursors.supersede(key, signature, previousRunId, runId);
  } finally {
    await session.release();
  }
}
