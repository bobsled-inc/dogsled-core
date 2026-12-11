import type { OssieCustomExtension } from './storage.js';
import {
  assertBounded,
  commonEntryKey,
  diagnostic,
  OSSIE_EXTENSION_VENDOR,
  OWN_EXTENSION,
  type ConversionObjectReference,
  type ConversionResult,
} from './common.js';

export class ExportFailure extends Error {
  constructor(
    readonly code: string,
    readonly diagnosticPath: string,
    message: string,
    readonly objectReference: ConversionObjectReference,
    readonly remedy: string
  ) {
    super(message);
  }
}

const vendors011 = new Set(['COMMON', 'SNOWFLAKE', 'SALESFORCE', 'DBT', 'DATABRICKS', 'GOODDATA']);

export function objectReference(dataset?: string, field?: string): ConversionObjectReference {
  return { documentPath: 'project', ...(dataset ? { dataset } : {}), ...(field ? { field } : {}) };
}

export function fail(
  code: string,
  path: string,
  message: string,
  remedy: string,
  reference = objectReference()
): never {
  throw new ExportFailure(code, path, message, reference, remedy);
}

export function warn(
  result: ConversionResult,
  code: string,
  path: string,
  message: string,
  remedy: string,
  reference = objectReference()
): void {
  result.diagnostics.push(diagnostic(code, path, message, 'warning', reference, remedy));
}

/**
 * Returns the preserved extensions of other tools that Ossie 0.1.1 can hold. `owner` names
 * the object, such as `field orders.id`, for the collision error.
 */
export function profileExtensions(
  values: readonly OssieCustomExtension[],
  extensionKey: string,
  result: ConversionResult,
  path: string,
  reference: ConversionObjectReference,
  owner: string
): OssieCustomExtension[] {
  const foreign = values.filter((entry) => entry.vendor_name !== OWN_EXTENSION);
  // Two COMMON entries with one key on one object are ambiguous to import.
  if (foreign.some((entry) => commonEntryKey(entry)?.key === extensionKey)) {
    fail(
      'extension_key_collision',
      path,
      `The ${owner} already has a preserved COMMON extension with the key ${extensionKey}, so the export cannot also write Dogsled metadata under that key.`,
      'Export with another extension key, or remove the preserved extension.',
      reference
    );
  }
  const kept = foreign.filter((entry) => vendors011.has(entry.vendor_name));
  for (const entry of foreign) {
    if (vendors011.has(entry.vendor_name)) continue;
    warn(
      result,
      'native_metadata_not_supported_by_profile',
      path,
      `Ossie 0.1.1 does not allow the ${entry.vendor_name} extension, so it was left out.`,
      `Ossie 0.1.1 allows only these vendor names: ${[...vendors011].join(', ')}.`,
      reference
    );
  }
  return kept;
}

/** Writes Dogsled metadata as a COMMON entry, with the data under the extension key. */
export function dogsledExtension(
  extensionKey: string,
  data: Record<string, unknown>
): OssieCustomExtension {
  assertBounded(data);
  return {
    vendor_name: OSSIE_EXTENSION_VENDOR,
    data: JSON.stringify({ [extensionKey]: data }),
  };
}
