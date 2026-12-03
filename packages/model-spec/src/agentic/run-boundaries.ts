/** How the run coordinator wraps host and storage calls, so their errors print safely. */
import { isCancellationError, runCancellable } from '@bobsled-inc/connections';
import { AgenticHostError } from './errors.js';
import { AgenticStateError } from './state-errors.js';

export async function boundary<T>(
  signal: AbortSignal,
  description: string,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await runCancellable(signal, operation);
  } catch (error) {
    if (isCancellationError(error, signal)) throw error;
    throw new AgenticHostError(description, { cause: error });
  }
}
export async function storage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (isCancellationError(error)) throw error;
    // State errors carry only safe text; other store errors are attached, never printed.
    if (error instanceof AgenticStateError) throw error;
    throw new AgenticStateError('unavailable', {}, { cause: error });
  }
}
