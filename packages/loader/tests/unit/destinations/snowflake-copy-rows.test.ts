import { describe, expect, it } from 'vitest';

import { SnowflakeDestination } from '../../../src/runtime/destinations/snowflake.js';

import type {
  SnowflakeConnectionLike,
  SnowflakeStatementResult,
} from '../../../src/runtime/destinations/snowflake.js';
import type { BatchEncoding, SchemaColumn } from '@bobsled-inc/protocol';

type Rows = Record<string, unknown>[];

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'title', type: 'string' },
];

/** The driver's count of updated rows, which is -1 for a COPY. */
const DRIVER_COUNT = -1;
/** What the UPDATE that backfills `_dogsled_loaded_at` after a Parquet COPY counts. */
const BACKFILL_COUNT = 100;

/** One row of a COPY's answer: a file that it read and the rows that it loaded from it. */
const copied = (file: string, rows: number): Record<string, unknown> => ({
  file,
  status: 'LOADED',
  rows_parsed: rows,
  rows_loaded: rows,
  error_limit: 1,
  errors_seen: 0,
});

/** Files of 2, 5 and 4 rows, then files of 3 and 6: no one file can make a total. */
const THREE_FILES: Rows = [copied('a.jsonl', 2), copied('b.jsonl', 5), copied('c.jsonl', 4)];
const TWO_FILES: Rows = [copied('d.parquet', 3), copied('e.parquet', 6)];
/** What a COPY answers when it found no file to load. */
const NO_FILE: Rows = [{ status: 'Copy executed with 0 files processed.' }];

/**
 * A Snowflake whose COPY statements answer from `copies`, one answer each, in order. Every result
 * counts -1 updated rows, as the driver counts a COPY, except the UPDATE that follows a Parquet
 * COPY, which counts the rows it changed.
 */
function fakeWarehouse(copies: Rows[]) {
  const statements: string[] = [];
  const pending = [...copies];
  const answer = (rows: Rows, affected: number): SnowflakeStatementResult => ({
    getRows: () => rows,
    getAffectedRows: () => affected,
    getColumns: () => [],
  });
  const connection: SnowflakeConnectionLike = {
    connect: async () => undefined,
    execute: async ({ sqlText }) => {
      statements.push(sqlText);
      if (sqlText.startsWith('COPY INTO')) return answer(pending.shift() ?? [], DRIVER_COUNT);
      return answer([], sqlText.startsWith('UPDATE') ? BACKFILL_COUNT : DRIVER_COUNT);
    },
    uploadFile: async () => ({ status: 'UPLOADED' }),
    isClosed: () => false,
    destroy: async () => undefined,
  };
  const destination = new SnowflakeDestination({
    account: 'example',
    username: 'loader',
    password: 'synthetic-password',
    warehouse: 'WH',
    database: 'DB',
    schema: 'PUBLIC',
    connectionFactory: () => connection,
  });
  const copyStatements = () => statements.filter((sql) => sql.startsWith('COPY INTO'));
  return { destination, copyStatements };
}

async function loadFile(
  destination: SnowflakeDestination,
  strategy: 'append' | 'full_refresh',
  encoding: BatchEncoding = { format: 'jsonl' }
) {
  await destination.initialize();
  return destination.loadAndFinalize(
    'PUBLIC',
    'orders',
    `/tmp/orders-1.${encoding.format}`,
    columns,
    strategy,
    [],
    encoding
  );
}

describe.each(['append', 'full_refresh'] as const)('a Snowflake %s load', (strategy) => {
  it('reports the rows that the files of its COPY loaded', async () => {
    const { destination, copyStatements } = fakeWarehouse([THREE_FILES]);
    const result = await loadFile(destination, strategy);
    expect(copyStatements()).toHaveLength(1);
    expect(result.rowsAffected).toBe(11);
  });

  it('reports no rows for a COPY that found no file to load', async () => {
    const { destination, copyStatements } = fakeWarehouse([NO_FILE]);
    const result = await loadFile(destination, strategy);
    expect(copyStatements()).toHaveLength(1);
    expect(result.rowsAffected).toBe(0);
  });

  it('counts the COPY, not the UPDATE that backfills a Parquet load', async () => {
    const { destination, copyStatements } = fakeWarehouse([THREE_FILES]);
    const result = await loadFile(destination, strategy, { format: 'parquet' });
    expect(copyStatements()).toHaveLength(1);
    expect(result.rowsAffected).toBe(11);
  });
});

describe('a Snowflake load from URIs', () => {
  const uris = ['s3://stage/run/part-0.parquet', 's3://stage/run/part-1.parquet'];

  it('reports the rows that the files of every COPY loaded', async () => {
    const { destination, copyStatements } = fakeWarehouse([THREE_FILES, TWO_FILES]);
    await destination.initialize();
    const result = await destination.loadFromUri('PUBLIC', 'orders', uris, columns);
    expect(copyStatements()).toHaveLength(2);
    expect(result.rowsAffected).toBe(20);
  });

  it('counts no rows for a URI whose COPY found no file to load', async () => {
    const { destination, copyStatements } = fakeWarehouse([THREE_FILES, NO_FILE]);
    await destination.initialize();
    const result = await destination.loadFromUri('PUBLIC', 'orders', uris, columns);
    expect(copyStatements()).toHaveLength(2);
    expect(result.rowsAffected).toBe(11);
  });

  it('reports no rows when no URI had a file to load', async () => {
    const { destination, copyStatements } = fakeWarehouse([NO_FILE, NO_FILE]);
    await destination.initialize();
    const result = await destination.loadFromUri('PUBLIC', 'orders', uris, columns);
    expect(copyStatements()).toHaveLength(2);
    expect(result.rowsAffected).toBe(0);
  });
});
