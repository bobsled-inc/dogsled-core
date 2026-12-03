import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CustomRunnerRegistry,
  type BigQueryIntegration,
  type RunnerFactoryContext,
  type SqlParams,
  type SqlRunnerModule,
} from '@bobsled-inc/connections';
import { quoteIdentifier } from '../../src/compiler/dialect.js';
import { hostRunners, readCheckpointIntegration } from './row-store-integrations.js';

const env = process.env;
export const bigQueryCheckpointEnabled = env.DOGSLED_MODEL_SPEC_BIGQUERY_CHECKPOINT === '1';

const q = (name: string) => quoteIdentifier(name, 'bigquery');
const systemName =
  /__dogsled_(?:cp_[a-f0-9]{48}_[cp]|bq_checkpoint_(?:log|cursors|header_\d{1,2}|guard_\d{1,2})|cursors)|_dogsled_pub_[a-f0-9]+_(?:control|stages|receipts)/;
const systemTable = new RegExp('`(' + systemName.source + ')`', 'g');
const wholeSystemName = new RegExp('^(?:' + systemName.source + ')$');
const unscopedSystemTable = /\b(?:__dogsled_|_dogsled_pub_)\w*/i;

export function bigQueryTableContention(error: unknown): boolean {
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (
      /too many table update operations|transaction is aborted due to concurrent update|could not serialize access/i.test(
        error.message
      )
    ) {
      return true;
    }
  }
  return false;
}

export interface BigQueryCheckpointDataset {
  integration: BigQueryIntegration;
  schema: string;
  namespace: string;
  open(context?: RunnerFactoryContext): Promise<SqlRunnerModule>;
}

export async function bigQueryCheckpointDataset(): Promise<BigQueryCheckpointDataset> {
  const account = env.BIGQUERY_IMPERSONATE_SERVICE_ACCOUNT;
  const credentials = env.BIGQUERY_IMPERSONATED_ADC_FILE;
  const project = env.BIGQUERY_PROJECT_ID;
  const location = env.BIGQUERY_LOCATION;
  const schema = env.DOGSLED_MODEL_SPEC_CHECKPOINT_SCHEMA;
  const config = env.DOGSLED_MODEL_SPEC_CHECKPOINT_INTEGRATION;
  if (
    !bigQueryCheckpointEnabled ||
    env.DOGSLED_MODEL_SPEC_BIGQUERY_GUARD !== '1' ||
    env.BIGQUERY_EMULATOR_HOST !== undefined ||
    !account ||
    account !== env.CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT ||
    !credentials ||
    credentials !== env.GOOGLE_APPLICATION_CREDENTIALS
  ) {
    throw new Error(
      'BigQuery checkpoint tests require explicit guard opt-in and impersonated credentials'
    );
  }
  if (
    !project ||
    !/^[a-z][a-z0-9-]+$/.test(project) ||
    !location ||
    !schema ||
    !/^[a-z_][a-z0-9_]*$/.test(schema) ||
    schema !== env.BIGQUERY_DATASET ||
    !config
  ) {
    throw new Error('BigQuery checkpoint tests require a guarded project and one existing dataset');
  }
  await access(credentials);
  const integration = await readCheckpointIntegration(config);
  if (
    integration.source_type !== 'bigquery' ||
    integration.auth.type !== 'adc' ||
    integration.connection.project_id !== project ||
    integration.connection.project_ids !== undefined ||
    (integration.connection.billing_project_id ?? project) !== project ||
    (integration.connection.default_location ?? integration.connection.location) !== location ||
    (integration.connection.dataset ?? schema) !== schema
  ) {
    throw new Error('The BigQuery checkpoint integration must match the guarded connection');
  }
  const { customRunners } = await hostRunners();
  const factory = customRunners?.get('bigquery', 'adc');
  if (!factory) throw new Error('BigQuery checkpoint tests require a guarded host runner');
  return {
    integration,
    schema,
    namespace: `${q(project)}.${q(schema)}`,
    open: (context = {}) => factory(integration, context),
  };
}

export async function verifyBigQueryCheckpointIdentity(dataset: BigQueryCheckpointDataset) {
  const runner = await dataset.open();
  try {
    const rows = await runner.query!('SELECT SESSION_USER() AS principal');
    if (rows.length !== 1 || rows[0]?.principal !== env.BIGQUERY_IMPERSONATE_SERVICE_ACCOUNT) {
      throw new Error('BigQuery checkpoint runner did not use the guarded service account');
    }
  } finally {
    await runner.close?.();
  }
}

export function scopeBigQueryCheckpointTables(
  dataset: BigQueryCheckpointDataset,
  prefix = `checkpoint_test_${randomUUID().replaceAll('-', '')}_`
) {
  if (!/^checkpoint_test_[a-f0-9]{32}_$/.test(prefix)) {
    throw new Error('Invalid BigQuery test table prefix');
  }

  const table = (name: string) => `${dataset.namespace}.${q(prefix + name)}`;
  const references = `${dataset.namespace}.`;
  function scopedSql(sql: string) {
    const scoped = sql.replace(systemTable, (match: string, name: string, offset: number) =>
      sql.startsWith(references, offset - references.length) ? q(prefix + name) : match
    );
    if (unscopedSystemTable.test(scoped)) {
      throw new Error('BigQuery checkpoint test SQL contains an unscoped system table');
    }
    return scoped;
  }
  function scopedParams(sql: string, params?: SqlParams) {
    if (!sql.includes('INFORMATION_SCHEMA') || !Array.isArray(params)) return params;
    return params.map((value) =>
      typeof value === 'string' && wholeSystemName.test(value) ? prefix + value : value
    );
  }
  async function open(context?: RunnerFactoryContext) {
    const runner = await dataset.open(context);
    return {
      ...runner,
      run: (sql, options) => runner.run(scopedSql(sql), options),
      query: async (sql, params, options) => {
        const rows = await runner.query!(scopedSql(sql), scopedParams(sql, params), options);
        if (!sql.includes('INFORMATION_SCHEMA')) return rows;
        return rows.map((row) =>
          typeof row.table_name === 'string' && row.table_name.startsWith(prefix)
            ? { ...row, table_name: row.table_name.slice(prefix.length) }
            : row
        );
      },
      ...(runner.appendRows && {
        appendRows: (target, rows, options) => {
          if (
            target.project !== dataset.integration.connection.project_id ||
            target.dataset !== dataset.schema ||
            !wholeSystemName.test(target.table)
          ) {
            throw new Error('BigQuery test streaming target is outside the guarded scope');
          }
          return runner.appendRows!({ ...target, table: prefix + target.table }, rows, options);
        },
      }),
    } satisfies SqlRunnerModule;
  }
  const customRunners = new CustomRunnerRegistry();
  customRunners.register('bigquery', 'adc', (_, context) => open(context));

  async function run(sql: string) {
    const scoped = scopedSql(sql);
    const runner = await dataset.open();
    try {
      await runner.run(scoped);
    } finally {
      await runner.close?.();
    }
  }

  async function cleanup() {
    const runner = await dataset.open();
    try {
      const tables = await runner.query!(
        `SELECT table_name, table_type FROM ${dataset.namespace}.INFORMATION_SCHEMA.TABLES WHERE STARTS_WITH(table_name, ?)`,
        [prefix]
      );
      for (const { table_name: name, table_type: type } of tables) {
        if (typeof name !== 'string' || !name.startsWith(prefix) || !/^\w+$/.test(name)) {
          throw new Error('Unexpected BigQuery table in test cleanup');
        }
        const object = type === 'VIEW' ? 'VIEW' : 'TABLE';
        for (let attempt = 0; ; attempt++) {
          try {
            await runner.run(`DROP ${object} IF EXISTS ${dataset.namespace}.${q(name)}`);
            break;
          } catch (error) {
            if (attempt === 3 || !bigQueryTableContention(error)) throw error;
            await delay(2_000 * 2 ** attempt);
          }
        }
      }
    } finally {
      await runner.close?.();
    }
  }

  return { prefix, table, open, customRunners, run, cleanup };
}
