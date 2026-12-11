/**
 * The warehouses of the live vector column suites. Each runs only when its variables are set.
 *
 * - Postgres (with pgvector): DOGSLED_LOADER_POSTGRES_URL, for example
 *   postgresql://postgres@127.0.0.1:5432/loader_test. Each run uses its own schema.
 * - ClickHouse: DOGSLED_LOADER_CLICKHOUSE_URL, the HTTP URL of the server with its user and
 *   password, on port 8123 for example.
 *   DOGSLED_LOADER_CLICKHOUSE_DATABASE names a database that exists (default: `default`); the
 *   tests drop only the tables they made.
 * - Snowflake (key pair): DOGSLED_LOADER_SNOWFLAKE_ACCOUNT, _USER, _ROLE, _WAREHOUSE, _DATABASE,
 *   _SCHEMA and _PRIVATE_KEY_PATH
 * - BigQuery (application default credentials): DOGSLED_LOADER_BIGQUERY_PROJECT, _DATASET and
 *   _LOCATION
 */

import { randomBytes } from 'node:crypto';

import type { DatabaseDestConfig } from '../../src/commands/run-database-destination.js';

const env = process.env;

function postgresConfig(prefix: string): DatabaseDestConfig | undefined {
  const raw = env['DOGSLED_LOADER_POSTGRES_URL'];
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The message never repeats the value, which holds a password.
    throw new Error('The PostgreSQL URL for the live test is not a valid URL.');
  }
  return {
    dest: 'postgres',
    host: url.hostname,
    port: Number(url.port || 5432),
    database: url.pathname.slice(1),
    schema: `vlab_${randomBytes(3).toString('hex')}`,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: false,
    bufferSize: 1_000,
    logFormat: 'text',
    tablePrefix: prefix,
  } as DatabaseDestConfig;
}

function clickhouseConfig(prefix: string): DatabaseDestConfig | undefined {
  const raw = env['DOGSLED_LOADER_CLICKHOUSE_URL'];
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The message never repeats the value, which holds a password.
    throw new Error('The ClickHouse URL for the live test is not a valid URL.');
  }
  return {
    dest: 'clickhouse',
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    database: env['DOGSLED_LOADER_CLICKHOUSE_DATABASE'] ?? 'default',
    username: decodeURIComponent(url.username || 'default'),
    password: url.password ? decodeURIComponent(url.password) : undefined,
    ssl: url.protocol === 'https:',
    vectorIndex: false,
    bufferSize: 1_000,
    logFormat: 'text',
    tablePrefix: prefix,
  } as unknown as DatabaseDestConfig;
}

function snowflakeConfig(prefix: string): DatabaseDestConfig | undefined {
  const get = (name: string) => env[`DOGSLED_LOADER_SNOWFLAKE_${name}`];
  if (!get('ACCOUNT')) return undefined;
  return {
    dest: 'snowflake',
    account: get('ACCOUNT'),
    username: get('USER'),
    privateKeyPath: get('PRIVATE_KEY_PATH'),
    authenticator: 'SNOWFLAKE_JWT',
    warehouse: get('WAREHOUSE'),
    database: get('DATABASE'),
    targetSchema: get('SCHEMA'),
    role: get('ROLE'),
    bufferSize: 1_000,
    logFormat: 'text',
    tablePrefix: prefix,
  } as unknown as DatabaseDestConfig;
}

function bigqueryConfig(prefix: string): DatabaseDestConfig | undefined {
  const get = (name: string) => env[`DOGSLED_LOADER_BIGQUERY_${name}`];
  if (!get('PROJECT')) return undefined;
  return {
    dest: 'bigquery',
    projectId: get('PROJECT'),
    datasetId: get('DATASET'),
    location: get('LOCATION'),
    bufferSize: 1_000,
    targetFileSizeMb: 256,
    logFormat: 'text',
    tablePrefix: prefix,
  } as unknown as DatabaseDestConfig;
}

/** The configured warehouses, whose tables carry `prefix`. */
export function liveVectorConfigs(prefix: string): DatabaseDestConfig[] {
  return [
    postgresConfig(prefix),
    clickhouseConfig(prefix),
    snowflakeConfig(prefix),
    bigqueryConfig(prefix),
  ].filter((config): config is DatabaseDestConfig => config !== undefined);
}
