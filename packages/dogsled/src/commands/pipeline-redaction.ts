import { CommandError } from '@bobsled-inc/protocol';

export type RedactPipelineValue = (value: string) => string;

export function createWorkloadIdentityRedactor(
  tokens: Iterable<string | undefined>
): RedactPipelineValue {
  const redactionTokens = [...tokens]
    .filter((token): token is string => Boolean(token))
    .filter((token, index, allTokens) => allTokens.indexOf(token) === index)
    .sort((left, right) => right.length - left.length);

  return (value) =>
    redactionTokens.reduce((redacted, token) => redacted.split(token).join('[REDACTED]'), value);
}

export function redactPipelineError(error: unknown, redact: RedactPipelineValue): unknown {
  if (typeof error === 'string') {
    return redact(error);
  }
  if (!(error instanceof Error)) {
    return new Error('Pipeline failed with an unknown thrown value.');
  }

  const errorWithMetadata = error as Error & {
    cause?: unknown;
    code?: unknown;
    exitCode?: unknown;
  };
  const sanitizedError =
    error instanceof CommandError
      ? new CommandError(redact(error.message), error.exitCode)
      : new Error(redact(error.message));
  sanitizedError.name = redact(error.name);
  if (error.stack) {
    sanitizedError.stack = redact(error.stack);
  }

  const sanitizedWithMetadata = sanitizedError as Error & {
    cause?: unknown;
    code?: unknown;
    exitCode?: unknown;
  };
  if (typeof errorWithMetadata.code === 'string') {
    sanitizedWithMetadata.code = redact(errorWithMetadata.code);
  } else if (typeof errorWithMetadata.code === 'number') {
    sanitizedWithMetadata.code = errorWithMetadata.code;
  }
  if (error instanceof CommandError) {
    sanitizedWithMetadata.exitCode = error.exitCode;
  } else if (typeof errorWithMetadata.exitCode === 'number') {
    sanitizedWithMetadata.exitCode = errorWithMetadata.exitCode;
  }
  if ('cause' in errorWithMetadata) {
    const cause = errorWithMetadata.cause;
    sanitizedWithMetadata.cause =
      cause instanceof Error
        ? redactPipelineError(cause, redact)
        : typeof cause === 'string'
          ? redact(cause)
          : cause === null ||
              typeof cause === 'number' ||
              typeof cause === 'boolean' ||
              typeof cause === 'undefined'
            ? cause
            : '[REDACTED]';
  }
  return sanitizedError;
}
