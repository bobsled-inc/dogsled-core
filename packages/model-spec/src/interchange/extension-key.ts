import { OSSIE_DEFAULT_EXTENSION_KEY, diagnostic, type ConversionDiagnostic } from './common.js';

export const OSSIE_EXTENSION_KEY_MAX_LENGTH = 64;

const extensionKeyPattern = /^[A-Z][A-Z0-9_]*$/;

export interface OssieExtensionKeyProblem {
  code: 'invalid_extension_key';
  message: string;
  remedy: string;
}

/**
 * Checks the key that Dogsled data sits under inside a `COMMON` extension. Returns nothing
 * when the key is allowed, and otherwise says what is wrong. Hosts can call this before they
 * store a key, so they refuse the same keys that export and import refuse.
 */
export function validateOssieExtensionKey(value: unknown): OssieExtensionKeyProblem | undefined {
  if (
    typeof value === 'string' &&
    value.length <= OSSIE_EXTENSION_KEY_MAX_LENGTH &&
    extensionKeyPattern.test(value)
  ) {
    return undefined;
  }
  // The value is not repeated here: it is caller input and can be long.
  return {
    code: 'invalid_extension_key',
    message: `An extension key must start with an uppercase letter, use only uppercase letters, digits and underscores, and have at most ${OSSIE_EXTENSION_KEY_MAX_LENGTH} characters.`,
    remedy: `Use a key such as ACME_DATA, or leave it out to use ${OSSIE_DEFAULT_EXTENSION_KEY}.`,
  };
}

/** The same check as a conversion diagnostic, for export and import entry points. */
export function extensionKeyDiagnostic(value: unknown): ConversionDiagnostic | undefined {
  const problem = validateOssieExtensionKey(value);
  return problem
    ? diagnostic(
        problem.code,
        'extensionKey',
        problem.message,
        'error',
        { documentPath: 'project' },
        problem.remedy
      )
    : undefined;
}
