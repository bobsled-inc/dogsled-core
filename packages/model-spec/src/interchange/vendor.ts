import { OSSIE_VENDOR, diagnostic, type ConversionDiagnostic } from './common.js';

/**
 * Vendor names an export may not use. Each one already means something to Ossie readers:
 * `TRACK` is the old Dogsled vendor name, and the rest are the vendors that OSI 0.1.1 lists.
 * The check ignores case, so `snowflake` is refused as well.
 */
export const OSSIE_RESERVED_VENDOR_NAMES = [
  'TRACK',
  'COMMON',
  'SNOWFLAKE',
  'SALESFORCE',
  'DBT',
  'DATABRICKS',
  'GOODDATA',
] as const;

export const OSSIE_VENDOR_NAME_MAX_LENGTH = 64;

const vendorNamePattern = /^[A-Z][A-Z0-9_]*$/;

export interface OssieVendorNameProblem {
  code: 'invalid_vendor_name' | 'reserved_vendor_name';
  message: string;
  remedy: string;
}

/**
 * Checks a vendor name for an Ossie export. Returns nothing when the name is allowed, and
 * otherwise says what is wrong. Hosts can call this before they store a name, so they refuse
 * the same names that the export refuses.
 */
export function validateOssieVendorName(value: unknown): OssieVendorNameProblem | undefined {
  if (typeof value === 'string') {
    const reserved = OSSIE_RESERVED_VENDOR_NAMES.find((name) => name === value.toUpperCase());
    if (reserved) {
      return {
        code: 'reserved_vendor_name',
        message: `Vendor name ${reserved} is reserved.`,
        remedy: `Choose a vendor name that is not one of ${OSSIE_RESERVED_VENDOR_NAMES.join(', ')}.`,
      };
    }
    if (value.length <= OSSIE_VENDOR_NAME_MAX_LENGTH && vendorNamePattern.test(value)) {
      return undefined;
    }
  }
  // The value is not repeated here: it is caller input and can be long.
  return {
    code: 'invalid_vendor_name',
    message: `A vendor name must start with an uppercase letter, use only uppercase letters, digits and underscores, and have at most ${OSSIE_VENDOR_NAME_MAX_LENGTH} characters.`,
    remedy: `Use a name such as ACME_DATA, or leave the vendor out to use ${OSSIE_VENDOR}.`,
  };
}

/** The same check as a conversion diagnostic, for export entry points. */
export function vendorNameDiagnostic(value: unknown): ConversionDiagnostic | undefined {
  const problem = validateOssieVendorName(value);
  return problem
    ? diagnostic(
        problem.code,
        'vendor',
        problem.message,
        'error',
        { documentPath: 'project' },
        problem.remedy
      )
    : undefined;
}
