/**
 * Staged mode against a real Postgres. Set DOGSLED_LOADER_POSTGRES_URL, for example
 * postgresql://postgres@127.0.0.1:5432/loader_test, to run it; without it the suite skips.
 * Each test uses its own schema and drops it.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runDatabaseLoader } from '../../src/commands/run.js';
import { discardStagedLoad, publishStagedLoad } from '../../src/commands/staged-commands.js';
import { DEFAULT_STAGED_DISK_RESERVE_BYTES } from '../../src/runtime/staged/manifest.js';
import { BufferingWritable } from '../helpers/stream.js';

import type { DatabaseDestConfig } from '../../src/commands/run-database-destination.js';

const url = process.env['DOGSLED_LOADER_POSTGRES_URL'];

interface PgClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  connect(): Promise<void>;
}

const at = '2026-11-30T00:00:00.000Z';
const line = (message: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...message })}\n`;
const columns = [
  { name: 'id', type: 'integer' },
  { name: 'doc', type: 'string' },
];
const schemaLine = (strategy = 'append', extra: Array<{ name: string; type: string }> = []) =>
  line({
    type: 'SCHEMA',
    stream: 'orders',
    schema: { columns: [...columns, ...extra] },
    key_properties: [],
    load_strategy: strategy,
  });
const rows = (count: number, doc = 'a', first = 0, extra: Record<string, unknown> = {}) =>
  Array.from({ length: count }, (_, index) =>
    line({
      type: 'RECORD',
      stream: 'orders',
      record: { id: first + index, doc, ...extra },
      time_extracted: at,
    })
  );

describe.skipIf(!url)('staged mode on Postgres', () => {
  let client: PgClient;
  let schema: string;
  let tempDir: string;
  let stagedDir: string;
  let config: DatabaseDestConfig;

  const connect = async (user?: string): Promise<PgClient> => {
    const { Client } = createRequire(import.meta.url)('pg') as {
      Client: new (options: { connectionString: string }) => PgClient;
    };
    const target = new URL(url!);
    if (user) target.username = user;
    const next = new Client({ connectionString: target.toString() });
    await next.connect();
    return next;
  };
  const configFor = (user?: string): DatabaseDestConfig => {
    const target = new URL(url!);
    return {
      dest: 'postgres',
      host: target.hostname,
      port: Number(target.port || 5432),
      database: target.pathname.slice(1),
      schema,
      username: user ?? decodeURIComponent(target.username),
      password: decodeURIComponent(target.password),
      ssl: false,
      bufferSize: 1_000,
      logFormat: 'text',
    } as DatabaseDestConfig;
  };
  const stage = async (lines: string[], attempt: string, user?: string) => {
    stagedDir = await fs.mkdtemp(path.join(tempDir, 'attempt-'));
    const stderr = new BufferingWritable();
    await runDatabaseLoader(configFor(user), {
      input: Readable.from(lines),
      stdout: new BufferingWritable(),
      stderr,
      staged: { dir: stagedDir, attempt, diskReserveBytes: DEFAULT_STAGED_DISK_RESERVE_BYTES },
      // The buffers check the disk; a test should not depend on how full this machine is.
      freeDiskBytes: async () => Number.MAX_SAFE_INTEGER,
    });
    return stderr.toString();
  };
  const publish = (stderr = new BufferingWritable()) =>
    publishStagedLoad(
      config,
      { dir: stagedDir },
      {
        stdout: new BufferingWritable(),
        stderr,
      }
    );
  const discard = () => discardStagedLoad(config, stagedDir, { stderr: new BufferingWritable() });
  const count = async (where = 'TRUE') =>
    Number(
      (await client.query(`SELECT count(*) AS n FROM "${schema}".orders WHERE ${where}`)).rows[0]?.[
        'n'
      ]
    );
  const stagingTables = async () =>
    (
      await client.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE '\\_dogsled\\_stg\\_%'",
        [schema]
      )
    ).rows.map((row) => String(row['table_name']));

  beforeEach(async () => {
    schema = `staged_${randomBytes(4).toString('hex')}`;
    client = await connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loader-staged-pg-'));
    config = configFor();
  });
  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('keeps a failed attempt out of the target, and publishes a rerun once', async () => {
    await stage([schemaLine(), ...rows(25_000)], 'attempt-1');
    expect(await count()).toBe(0);
    expect(await stagingTables()).toHaveLength(1);
    expect(await discard()).toBe(0);
    expect(await stagingTables()).toEqual([]);
    expect(await count()).toBe(0);

    await stage([schemaLine(), ...rows(25_000)], 'attempt-2');
    expect(await count()).toBe(0);
    expect(await publish()).toBe(0);
    expect(await count()).toBe(25_000);
    expect(await count('_dogsled_loaded_at IS NULL')).toBe(0);
    expect(await publish()).toBe(0);
    expect(await count()).toBe(25_000);
    expect(await stagingTables()).toEqual([]);
  });

  it('keeps the old rows through a failed full refresh and replaces them on publish', async () => {
    await stage([schemaLine('full_refresh'), ...rows(5, 'old')], 'attempt-0');
    await publish();
    expect(await count("doc = 'old'")).toBe(5);

    await stage([schemaLine('full_refresh'), ...rows(3, 'new')], 'attempt-1');
    expect(await count("doc = 'old'")).toBe(5);
    await discard();
    expect(await count()).toBe(5);

    await stage([schemaLine('full_refresh'), ...rows(3, 'new')], 'attempt-2');
    await publish();
    expect(await count()).toBe(3);
    expect(await count("doc = 'new'")).toBe(3);
  });

  it('gives the staging table columns a later SCHEMA adds, and deletes REPLACE slices at publish', async () => {
    await stage([schemaLine(), ...rows(2, 'a'), ...rows(2, 'b', 10)], 'attempt-0');
    await publish();
    const replace = line({ type: 'REPLACE', stream: 'orders', key: 'doc', values: ['a'] });
    await stage(
      [
        schemaLine(),
        replace,
        ...rows(1, 'a', 20),
        schemaLine('append', [{ name: 'note', type: 'string' }]),
        ...rows(1, 'a', 21, { note: 'later' }),
      ],
      'attempt-1'
    );
    expect(await count("doc = 'a'")).toBe(2);
    await publish();
    expect(await count("doc = 'a'")).toBe(2);
    expect(await count('id IN (20, 21)')).toBe(2);
    expect(await count("note = 'later'")).toBe(1);
    expect(await count("doc = 'b'")).toBe(2);
  });

  it('refuses a staging table that a crash emptied, and leaves the target as it is', async () => {
    await stage([schemaLine('full_refresh'), ...rows(5, 'old')], 'attempt-0');
    await publish();
    await stage([schemaLine('full_refresh'), ...rows(3, 'new')], 'attempt-1');
    const [staging] = await stagingTables();
    // What crash recovery does to an UNLOGGED table: it keeps the table and empties it.
    await client.query(`TRUNCATE "${schema}"."${staging}"`);
    const stderr = new BufferingWritable();
    expect(await publish(stderr)).toBe(1);
    expect(stderr.toString()).toMatch(/holds 0 rows, but the run staged 3/);
    expect(await count()).toBe(5);
    expect(await count("doc = 'old'")).toBe(5);
    expect(await stagingTables()).toHaveLength(1);
  });

  it('stages into a target with a default, an identity and a generated column, as a direct load does', async () => {
    await client.query(
      `CREATE TABLE "${schema}".orders (
         id bigint, doc text,
         created_at timestamptz NOT NULL DEFAULT now(),
         seq bigint GENERATED ALWAYS AS IDENTITY,
         doc_length integer GENERATED ALWAYS AS (length(doc)) STORED,
         _time_extracted timestamptz,
         _dogsled_loaded_at timestamptz DEFAULT now())`
    );
    await stage([schemaLine(), ...rows(3, 'abc')], 'attempt-0');
    expect(await count()).toBe(0);
    expect(await publish()).toBe(0);
    expect(await count()).toBe(3);
    expect(await count('created_at IS NOT NULL AND seq IS NOT NULL AND doc_length = 3')).toBe(3);
    expect(await stagingTables()).toEqual([]);
  });

  it('removes the manifest when it discards, so a later publish has nothing to report', async () => {
    await stage([schemaLine(), ...rows(3)], 'attempt-0');
    expect(await discard()).toBe(0);
    await expect(publish()).rejects.toThrow(/holds no manifest/);
    expect(await count()).toBe(0);
  });

  it('loads straight into the target when the role cannot create a table', async () => {
    const role = `limited_${randomBytes(3).toString('hex')}`;
    await stage([schemaLine(), ...rows(1)], 'attempt-0');
    await publish();
    await client.query(`CREATE ROLE ${role} LOGIN`);
    try {
      // The loader's start-up CREATE SCHEMA IF NOT EXISTS needs CREATE on the database;
      // without CREATE on the schema, the role still cannot create a table in it.
      await client.query(`GRANT CREATE ON DATABASE "${config.database}" TO ${role}`);
      await client.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role}`);
      await client.query(`GRANT SELECT, INSERT ON "${schema}".orders TO ${role}`);
      const log = await stage([schemaLine(), ...rows(2, 'a', 100)], 'attempt-1', role);
      expect(log).toMatch(/loading straight into orders, without staging/);
      expect(await count()).toBe(3);
    } finally {
      await client.query(`DROP OWNED BY ${role}`);
      await client.query(`DROP ROLE ${role}`);
    }
  });
});
