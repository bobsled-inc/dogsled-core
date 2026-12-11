import { Ajv2020 } from 'ajv/dist/2020.js';
import { z } from 'zod';

import { CommandError } from '../errors.js';
import {
  commonEntryKey,
  OSSIE_DEFAULT_EXTENSION_KEY,
  OWN_EXTENSION,
} from '../interchange/common.js';
import upstreamSchema from './upstream-schema-0.1.1.json' with { type: 'json' };
import {
  OssieSemanticModelSchema,
  type OssieReadNote,
  type OssieReadOptions,
  type ParsedOssieDocument,
} from './profile-types.js';

export const OSSIE_0_1_1_REVISION = 'faf581054dcf7964d5fe0ceae7d6f415c8ce32a5';
const validate = new Ajv2020({ strict: false, allErrors: false }).compile(upstreamSchema);
const documentSchema = z.object({
  version: z.literal('0.1.1'),
  semantic_model: z.array(OssieSemanticModelSchema),
});

interface ExtensionOwner {
  custom_extensions?: Array<{ vendor_name: string; data: string }>;
}

/**
 * Ossie 0.1.1 has a fixed list of vendor names, so Dogsled data is a `COMMON` entry whose
 * data is one object with one key. This marks the entries under a readable key as Dogsled's
 * own and leaves every other entry as it is, for the converter to keep as foreign data.
 */
function markOwnExtensions(
  owner: ExtensionOwner,
  keys: readonly string[],
  where: string,
  notes: OssieReadNote[]
): void {
  const entries = owner.custom_extensions;
  if (!entries?.length) return;
  const found = entries.map((entry) => commonEntryKey(entry));
  const chosen = keys.find((key) => found.some((entry) => entry?.key === key));
  if (chosen === undefined) return;
  owner.custom_extensions = entries.map((entry, index) =>
    found[index]?.key === chosen
      ? { vendor_name: OWN_EXTENSION, data: JSON.stringify(found[index].value) }
      : entry
  );
  for (const key of keys) {
    const count = found.filter((entry) => entry?.key === key).length;
    if (key === chosen || count === 0) continue;
    if (count > 1) {
      throw new CommandError(
        `${where}: This object has ${count} Dogsled extensions under ${key}. An object can have only one. Remove the duplicate.`,
        2
      );
    }
    notes.push({
      code: 'extension_key_not_read',
      path: where,
      message: `This object has Dogsled extensions under both ${chosen} and ${key}. Only ${chosen} was read. The ${key} entry was kept as foreign data.`,
      remedy: `Remove the ${key} entry if it is out of date.`,
    });
  }
}

export function readOssie011(
  document: unknown,
  path: string,
  options: OssieReadOptions = {}
): ParsedOssieDocument {
  if (!validate(document)) {
    const error = validate.errors?.[0];
    const hint = error?.instancePath.endsWith('/vendor_name')
      ? ' Ossie 0.1.1 allows only the vendor names COMMON, SNOWFLAKE, SALESFORCE, DBT, DATABRICKS and GOODDATA. If Dogsled wrote this file, export it again.'
      : '';
    throw new CommandError(
      `${path}: Invalid Ossie document (0.1.1, schema ${OSSIE_0_1_1_REVISION}): ${error?.instancePath || '/'} ${error?.message ?? 'schema validation failed'}.${hint}`,
      2
    );
  }
  const semanticModels = documentSchema.parse(document).semantic_model;
  const keys = [...new Set(options.extensionKeys ?? [OSSIE_DEFAULT_EXTENSION_KEY])];
  const notes: OssieReadNote[] = [];
  for (const model of semanticModels) {
    const base = `${path}#`;
    markOwnExtensions(model, keys, `${base}semantic_model.${model.name}`, notes);
    for (const dataset of model.datasets) {
      markOwnExtensions(dataset, keys, `${base}datasets.${dataset.name}`, notes);
      for (const field of dataset.fields ?? []) {
        markOwnExtensions(
          field,
          keys,
          `${base}datasets.${dataset.name}.fields.${field.name}`,
          notes
        );
      }
    }
    for (const metric of model.metrics ?? []) {
      markOwnExtensions(metric, keys, `${base}metrics.${metric.name}`, notes);
    }
    for (const relationship of model.relationships ?? []) {
      markOwnExtensions(relationship, keys, `${base}relationships.${relationship.name}`, notes);
    }
  }
  return { profile: '0.1.1', semanticModels, notes };
}
