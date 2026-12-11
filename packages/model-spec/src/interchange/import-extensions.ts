import { z } from 'zod';

import type { OssieMetric, OssieRelationship } from '../ossie/profile-types.js';
import {
  assertBounded,
  errorMessage,
  extensions,
  OWN_EXTENSION,
  type ConversionObjectReference,
} from './common.js';
import type { OssieCustomExtension } from './storage.js';

/** The whole expression, kept in the extension when Ossie 0.1.1 cannot list every dialect. */
export const preservedExpression = z
  .object({
    dialects: z
      .array(z.object({ dialect: z.string().min(1), expression: z.string().min(1) }).strict())
      .min(1),
  })
  .strict();
export class ImportFailure extends Error {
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

export function ref(
  documentPath: string,
  dataset?: string,
  field?: string
): ConversionObjectReference {
  return { documentPath, ...(dataset ? { dataset } : {}), ...(field ? { field } : {}) };
}

export function fail(
  code: string,
  path: string,
  objectReference: ConversionObjectReference,
  message: string,
  remedy: string
): never {
  throw new ImportFailure(code, path, message, objectReference, remedy);
}

export function dogsledExtension(
  owner: { custom_extensions?: OssieCustomExtension[] },
  path: string,
  objectReference: ConversionObjectReference
): Record<string, unknown> | undefined {
  const entries = extensions(owner).filter((entry) => entry.vendor_name === OWN_EXTENSION);
  if (entries.length > 1) {
    fail(
      'invalid_dogsled_extension',
      path,
      objectReference,
      'An owner can contain only one Dogsled extension.',
      'Remove the duplicate Dogsled extension.'
    );
  }
  if (!entries[0]) return undefined;
  try {
    const parsed: unknown = JSON.parse(entries[0].data);
    assertBounded(parsed);
    return z.record(z.string(), z.unknown()).parse(parsed);
  } catch (error) {
    fail(
      'invalid_dogsled_extension',
      path,
      objectReference,
      `Dogsled extension data must be a bounded JSON object: ${errorMessage(error)}`,
      'Replace the extension data with a valid JSON object string.'
    );
  }
}

export function metricExtension(
  metric: OssieMetric,
  path: string,
  objectReference: ConversionObjectReference
): {
  datasets?: string[];
  expression?: string;
  datatype?: string;
  semantic_expression?: z.infer<typeof preservedExpression>;
  synonyms?: string[];
  tags?: string[];
} {
  const extension = dogsledExtension(metric, path, objectReference);
  if (!extension) return {};
  if (extension['extension_version'] === undefined) {
    const parsed = z
      .object({ tags: z.array(z.string()).optional() })
      .strict()
      .safeParse(extension);
    if (parsed.success) return parsed.data;
  } else if (extension['extension_version'] === '2') {
    const parsed = z
      .object({
        extension_version: z.literal('2'),
        datasets: z.array(z.string()).min(1),
        expression: z.string().min(1),
        datatype: z.string().min(1).optional(),
        semantic_expression: preservedExpression.optional(),
        synonyms: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
      })
      .strict()
      .safeParse(extension);
    if (parsed.success) return parsed.data;
  } else {
    fail(
      'unsupported_extension_version',
      path,
      objectReference,
      'Unsupported Dogsled metric extension version.',
      'Use extension version 2.'
    );
  }
  fail(
    'invalid_dogsled_extension',
    path,
    objectReference,
    'Invalid Dogsled metric extension.',
    'Use the documented metric extension properties.'
  );
}

export function relationshipExtension(
  relationship: OssieRelationship,
  path: string,
  objectReference: ConversionObjectReference
): {
  left_side?: 'from' | 'to';
  relationship_type?: 'one_to_one' | 'one_to_many' | 'many_to_one' | 'many_to_many';
  join_type?: 'inner' | 'left';
  description?: string;
  tags?: string[];
} {
  const extension = dogsledExtension(relationship, path, objectReference);
  if (!extension) return {};
  const base = {
    join_type: z.enum(['inner', 'left']).optional(),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
  };
  if (extension['extension_version'] === undefined) {
    const parsed = z.object(base).strict().safeParse(extension);
    if (parsed.success) return parsed.data;
  } else if (extension['extension_version'] === '2') {
    const parsed = z
      .object({
        extension_version: z.literal('2'),
        left_side: z.enum(['from', 'to']),
        relationship_type: z.enum(['one_to_one', 'one_to_many', 'many_to_one', 'many_to_many']),
        ...base,
      })
      .strict()
      .safeParse(extension);
    if (parsed.success) return parsed.data;
  } else {
    fail(
      'unsupported_extension_version',
      path,
      objectReference,
      'Unsupported Dogsled relationship extension version.',
      'Use extension version 2.'
    );
  }
  fail(
    'invalid_dogsled_extension',
    path,
    objectReference,
    'Invalid Dogsled relationship extension.',
    'Use the documented relationship extension properties.'
  );
}
