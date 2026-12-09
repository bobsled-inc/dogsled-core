import type { OssieCustomExtension } from './storage.js';
import {
  assertBounded,
  diagnostic,
  OSSIE_VENDOR,
  type ConversionObjectReference,
  type ConversionResult,
} from './common.js';
import type { OssieVersion } from './export.js';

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
 * Returns the preserved extensions of other vendors that the profile can hold. `owner` names
 * the object, such as `field orders.id`, for the collision error.
 */
export function profileExtensions(
  values: readonly OssieCustomExtension[],
  version: OssieVersion,
  vendor: string,
  result: ConversionResult,
  path: string,
  reference: ConversionObjectReference,
  owner: string
): OssieCustomExtension[] {
  const foreign = values.filter((entry) => entry.vendor_name !== OSSIE_VENDOR);
  if (version === '0.2.0.dev0') {
    // Two entries with one vendor name on one object are ambiguous to readers.
    if (foreign.some((entry) => entry.vendor_name === vendor)) {
      fail(
        'vendor_name_collision',
        path,
        `The ${owner} already has a preserved ${vendor} extension, so the export cannot also write Dogsled metadata as ${vendor}.`,
        'Export with another vendor name, or remove the preserved extension.',
        reference
      );
    }
    return foreign;
  }
  const kept = foreign.filter((entry) => vendors011.has(entry.vendor_name));
  for (const entry of foreign) {
    if (vendors011.has(entry.vendor_name)) continue;
    warn(
      result,
      'native_metadata_not_supported_by_profile',
      path,
      `Ossie 0.1.1 does not allow the ${entry.vendor_name} extension.`,
      'Use Ossie 0.2.0.dev0 to preserve this extension.',
      reference
    );
  }
  return kept;
}

export function dogsledExtension(
  vendor: string,
  data: Record<string, unknown>
): OssieCustomExtension {
  assertBounded(data);
  return { vendor_name: vendor, data: JSON.stringify(data) };
}
