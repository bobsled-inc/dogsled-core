/**
 * Support for the PostgreSQL load suites that need a setup of their own: a database, a role and a
 * schema for each suite, made through the superuser URL in DOGSLED_LOADER_POSTGRES_URL, and
 * dropped afterwards.
 */

import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

import type { VectorColumnPlan } from '@bobsled-inc/protocol';

import { runDatabaseLoader } from '../../src/commands/run.js';
import { BufferingWritable } from '../helpers/stream.js';

import type { DatabaseDestConfig } from '../../src/commands/run-database-destination.js';

export const adminUrl = process.env['DOGSLED_LOADER_POSTGRES_URL'];

export interface PgClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  connect(): Promise<void>;
}

export async function connect(database?: string): Promise<PgClient> {
  const { Client } = createRequire(import.meta.url)('pg') as {
    Client: new (options: { connectionString: string }) => PgClient;
  };
  const url = new URL(adminUrl!);
  if (database) url.pathname = `/${database}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

export const line = (message: Record<string, unknown>) =>
  `${JSON.stringify({ _v: 1, ...message })}\n`;
/** A time `minute` minutes into a day. */
export const at = (minute: number) => `2026-12-01T00:${String(minute).padStart(2, '0')}:00.000Z`;

export interface Row {
  id: number | null;
  body?: string;
  vector?: number[] | null;
  at?: string;
}

/** The messages of one stream: a SCHEMA, then one RECORD for each row. */
export function stream(
  name: string,
  strategy: 'append' | 'merge' | 'full_refresh',
  rows: Row[],
  options: { vector?: number | false; model?: string } = {}
): string[] {
  const dimension = options.vector === undefined ? 3 : options.vector;
  return [
    line({
      type: 'SCHEMA',
      stream: name,
      schema: {
        columns: [
          { name: 'id', type: 'integer' },
          { name: 'body', type: 'string' },
          ...(dimension === false
            ? []
            : [
                {
                  name: 'body_embedding',
                  type: 'vector',
                  dimension,
                  ...(options.model
                    ? { embedded_from: { column: 'body', provider: 'acme', model: options.model } }
                    : {}),
                },
              ]),
        ],
      },
      key_properties: strategy === 'merge' ? ['id'] : [],
      load_strategy: strategy,
    }),
    ...rows.map((row) =>
      line({
        type: 'RECORD',
        stream: name,
        record: {
          id: row.id,
          body: row.body ?? `note ${row.id}`,
          ...(dimension === false
            ? {}
            : { body_embedding: row.vector === undefined ? [row.id, 0.5, 0.25] : row.vector }),
        },
        time_extracted: row.at ?? at(0),
      })
    ),
  ];
}

export interface IsolatedDatabase {
  database: string;
  role: string;
  schema: string;
  /** A superuser connection to the new database. */
  admin: PgClient;
  /** The loader's configuration: the role, which has no right to create in the database. */
  config: DatabaseDestConfig;
  /** Load `lines` as the role. */
  run(lines: string[], vectorPlan?: VectorColumnPlan, extra?: object): Promise<void>;
  /** The role's view of the database, as a client. */
  connectAsRole(): Promise<PgClient>;
  drop(): Promise<void>;
}

/**
 * A database of its own with a schema that belongs to a role. The role can use the database and
 * its schema, and create nothing else. `extensionSchema` installs the pgvector extension in a
 * schema of that name, which the role may use but its search path doesn't include.
 */
export async function createIsolatedDatabase(
  kind: string,
  options: { extensionSchema?: string } = {}
): Promise<IsolatedDatabase> {
  const suffix = randomBytes(3).toString('hex');
  const password = `pw_${randomBytes(6).toString('hex')}`;
  const database = `loads_${kind}_${suffix}`;
  const role = `loads_${kind}_role_${suffix}`;
  const schema = `target_${suffix}`;
  const root = await connect();
  await root.query(`CREATE DATABASE "${database}"`);
  let admin: PgClient | undefined;
  try {
    await root.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
    admin = await connect(database);
    await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
    await admin.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`);
    if (options.extensionSchema) {
      await admin.query(`CREATE SCHEMA "${options.extensionSchema}"`);
      await admin.query(`CREATE EXTENSION vector SCHEMA "${options.extensionSchema}"`);
      await admin.query(`GRANT USAGE ON SCHEMA "${options.extensionSchema}" TO "${role}"`);
    }
  } catch (error) {
    // A step after CREATE DATABASE failed: leave neither the database nor the role behind.
    await admin?.end().catch(() => undefined);
    await root.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
    await root.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
    throw error;
  } finally {
    await root.end();
  }
  const url = new URL(adminUrl!);
  const config = {
    dest: 'postgres',
    host: url.hostname,
    port: Number(url.port || 5432),
    database,
    schema,
    username: role,
    password,
    ssl: false,
    bufferSize: 1_000,
    logFormat: 'text',
  } as DatabaseDestConfig;
  return {
    database,
    role,
    schema,
    admin: admin!,
    config,
    run: (lines, vectorPlan, extra = {}) =>
      runDatabaseLoader({ ...config, ...extra } as DatabaseDestConfig, {
        input: Readable.from(lines),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        ...(vectorPlan ? { vectorPlan } : {}),
      }),
    connectAsRole: async () => {
      const { Client } = createRequire(import.meta.url)('pg') as {
        Client: new (options: { connectionString: string }) => PgClient;
      };
      const asRole = new URL(adminUrl!);
      asRole.pathname = `/${database}`;
      asRole.username = role;
      asRole.password = password;
      const client = new Client({ connectionString: asRole.toString() });
      await client.connect();
      return client;
    },
    drop: async () => {
      await admin.end();
      const again = await connect();
      await again.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await again.query(`DROP ROLE IF EXISTS "${role}"`);
      await again.end();
    },
  };
}
