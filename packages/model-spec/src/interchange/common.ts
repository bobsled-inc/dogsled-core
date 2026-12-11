import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parse as parseYaml, stringify } from 'yaml';
import { CommandError } from '../errors.js';
import { boundedJsonProblem, type BoundedJsonLimits } from './storage.js';

/** Every Dogsled extension in an Ossie 0.1.1 file uses this vendor name. */
export const OSSIE_EXTENSION_VENDOR = 'COMMON';
/** The key that Dogsled data sits under inside a `COMMON` entry when the caller names none. */
export const OSSIE_DEFAULT_EXTENSION_KEY = 'BOBSLED';
/**
 * Marks an extension as Dogsled's own between a version reader and the shared converter.
 * It is never written to a file: Ossie 0.1.1 does not allow it as a vendor name.
 */
export const OWN_EXTENSION = 'DOGSLED';
export interface ConversionObjectReference {
  documentPath: string;
  dataset?: string;
  field?: string;
  targetPath?: string;
}
export interface ConversionDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  path: string;
  objectReference: ConversionObjectReference;
  message: string;
  remedy: string;
}
export interface ConversionFile {
  path: string;
  content: string;
  document: Record<string, unknown>;
}
export interface ConversionResult {
  ok: boolean;
  ready: boolean;
  files: ConversionFile[];
  diagnostics: ConversionDiagnostic[];
}
export const recordSchema = z.record(z.string(), z.unknown());
export function record(value: unknown): Record<string, unknown> {
  return recordSchema.parse(value);
}
export function omit(
  value: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}
export function identity(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}
export function file(path: string, document: Record<string, unknown>): ConversionFile {
  return { path, document, content: stringify(document, { lineWidth: 0 }) };
}
export function parseInterchangeInput(content: string, path: string): unknown {
  if (Buffer.byteLength(content, 'utf8') > 1_000_000) {
    throw new CommandError(`${path}: Input exceeds 1 MB`, 2);
  }
  const value: unknown = path.endsWith('.json')
    ? JSON.parse(content)
    : parseYaml(content, { maxAliasCount: 0 });
  assertBounded(value);
  return value;
}
export function parseOssieYaml(content: string, path: string): unknown {
  if (Buffer.byteLength(content, 'utf8') > 1_000_000) {
    throw new CommandError(`${path}: Input exceeds 1 MB`, 2);
  }
  const value: unknown = parseYaml(content, { maxAliasCount: 0 });
  assertBounded(value);
  return value;
}
/**
 * `label` names the input, such as `project#datasets.orders`, so the error says where to look.
 */
export function assertBounded(value: unknown, label?: string, limits?: BoundedJsonLimits): void {
  const problem = boundedJsonProblem(value, limits);
  if (!problem) return;
  const where = [label, problem.path].filter(Boolean).join(' at ');
  throw new CommandError(
    `Input must be bounded JSON data, without cycles or unsafe property keys: ${where ? `${where} ` : 'the value '}${problem.reason}.`,
    2
  );
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function diagnostic(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
  objectReference: ConversionObjectReference = { documentPath: path.split('#')[0] ?? path },
  remedy = 'Review the diagnostic and update the input before converting again.'
): ConversionDiagnostic {
  return { code, severity, path, objectReference, message, remedy };
}
export function extensions(
  metadata: Record<string, unknown>
): { vendor_name: string; data: string }[] {
  return z
    .array(z.object({ vendor_name: z.string(), data: z.string() }))
    .parse(metadata['custom_extensions'] ?? []);
}
export function foreignMetadata(
  value: Record<string, unknown>,
  mapped: readonly string[]
): Record<string, unknown> {
  const result = omit(value, [...mapped, 'custom_extensions']);
  const foreign = extensions(value).filter((e) => e.vendor_name !== OWN_EXTENSION);
  if (foreign.length) result['custom_extensions'] = foreign;
  return result;
}

/**
 * The key of a `COMMON` entry whose data is one JSON object with one key, such as
 * `{"BOBSLED":{...}}`. Returns nothing for any other entry, which belongs to another tool.
 */
export function commonEntryKey(entry: {
  vendor_name: string;
  data: string;
}): { key: string; value: unknown } | undefined {
  if (entry.vendor_name !== OSSIE_EXTENSION_VENDOR) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.data);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const entries = Object.entries(parsed);
  if (entries.length !== 1) return undefined;
  return { key: entries[0]![0], value: entries[0]![1] };
}
