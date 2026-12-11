import { CommandError } from '../errors.js';
import { readOssie011 } from './profile-0.1.1.js';
import type { OssieReadOptions, ParsedOssieDocument } from './profile-types.js';

/**
 * Picks the reader from the document's `version`. Each reader checks the document against
 * its own schema and returns one shape, so the converter does not depend on the version.
 */
export function readOssieProfile(
  document: unknown,
  path: string,
  options: OssieReadOptions = {}
): ParsedOssieDocument {
  if (!document || typeof document !== 'object' || !('version' in document)) {
    throw new CommandError(`${path}: Ossie version is required`, 2);
  }
  if (document.version === '0.1.1') return readOssie011(document, path, options);
  throw new CommandError(
    `${path}: Unsupported Ossie version ${String(document.version)}. Dogsled reads Ossie 0.1.1 only.`,
    2
  );
}

export type { OssieReadNote, OssieReadOptions, ParsedOssieDocument } from './profile-types.js';
