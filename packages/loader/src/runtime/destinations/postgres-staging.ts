/**
 * Staged mode for Postgres. Rows wait in an UNLOGGED table beside the target: the pool lends a new
 * client for each call, so a TEMP table would vanish between flushes. The table has only the
 * columns the loader writes, with their types and nothing else. LIKE would copy every NOT NULL
 * without its default, so a target column with a default or an identity, which a direct load
 * leaves to the target, would fail the staging insert; and publish would then try to insert into
 * a generated column. Publish runs on one client in one transaction: it checks that the table
 * holds the rows the run staged, since a crash empties an UNLOGGED table but leaves it, deletes
 * what a full refresh or REPLACE replaces, inserts the staged rows and drops the staging table.
 * DDL is transactional in Postgres, so a publish run again after a commit finds no staging table
 * and changes nothing. A full refresh deletes rather than truncates: TRUNCATE would block every
 * reader of the target until the insert commits.
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

import { SYSTEM_COLUMNS } from './database.js';

import type { SchemaColumn } from '@bobsled-inc/protocol';
import type { LoadResult, StagedTablePublish, StagingTableRef } from './database.js';
import type { PostgresPoolClientLike } from './postgres.js';

/** Postgres binds at most 65,535 parameters in one statement. */
const MAX_BIND_PARAMETERS = 65_535;
/** Staged inserts send up to this many rows per statement. */
const STAGED_INSERT_ROWS = 10_000;
const DELETE_BATCH_SIZE = 500;
const INSUFFICIENT_PRIVILEGE = '42501';

export const POSTGRES_MAX_IDENTIFIER_LENGTH = 63;

export function quotePostgresIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function qualified(schema: string, table: string): string {
  return `${quotePostgresIdentifier(schema)}.${quotePostgresIdentifier(table)}`;
}

export function isInsufficientPrivilege(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === INSUFFICIENT_PRIVILEGE;
}

/** The staging table, with the named columns of the target and no rows. */
export function createStagingTableSql(ref: StagingTableRef, columns: readonly string[]): string {
  return (
    `CREATE UNLOGGED TABLE IF NOT EXISTS ${qualified(ref.stagingSchema, ref.staging)} AS ` +
    `SELECT ${columns.map(quotePostgresIdentifier).join(', ')} ` +
    `FROM ${qualified(ref.schema, ref.table)} WITH NO DATA`
  );
}

/** ALTERs that give the staging table the target columns it lacks or holds with an old type. */
export function stagingColumnChanges(
  ref: StagingTableRef,
  target: ReadonlyMap<string, string>,
  staging: ReadonlyMap<string, string>
): string[] {
  const table = qualified(ref.stagingSchema, ref.staging);
  const changes: string[] = [];
  for (const [name, type] of target) {
    const current = staging.get(name);
    const column = quotePostgresIdentifier(name);
    if (current === undefined) {
      changes.push(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    } else if (current.toUpperCase() !== type.toUpperCase()) {
      changes.push(
        `ALTER TABLE ${table} ALTER COLUMN ${column} TYPE ${type} USING ${column}::${type}`
      );
    }
  }
  return changes;
}

type SerializeValue = (value: unknown, type: SchemaColumn['type']) => unknown;

/**
 * Insert a flushed JSONL file into the staging table in one transaction, so a failed file leaves
 * no rows and can run again. It reads the file line by line and sends large statements, so a
 * gigabyte flush keeps memory flat and costs few round trips.
 */
export async function insertStagingFile(
  client: PostgresPoolClientLike,
  ref: StagingTableRef,
  filePath: string,
  columns: SchemaColumn[],
  serialize: SerializeValue
): Promise<LoadResult> {
  await client.query('BEGIN');
  try {
    const result = await insertStagingRows(client, ref, filePath, columns, serialize);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function insertStagingRows(
  client: PostgresPoolClientLike,
  ref: StagingTableRef,
  filePath: string,
  columns: SchemaColumn[],
  serialize: SerializeValue
): Promise<LoadResult> {
  const names = [...columns.map((column) => column.name), SYSTEM_COLUMNS.TIME_EXTRACTED];
  const columnList = names.map(quotePostgresIdentifier).join(', ');
  const rowsPerStatement = Math.max(
    1,
    Math.min(STAGED_INSERT_ROWS, Math.floor(MAX_BIND_PARAMETERS / names.length))
  );
  const table = qualified(ref.stagingSchema, ref.staging);
  let values: unknown[] = [];
  let tuples: string[] = [];
  let rowsAffected = 0;

  const send = async (): Promise<void> => {
    if (tuples.length === 0) return;
    const result = await client.query(
      `INSERT INTO ${table} (${columnList}) VALUES ${tuples.join(', ')}`,
      values
    );
    rowsAffected += result.rowCount ?? 0;
    values = [];
    tuples = [];
  };

  const lines = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const record = JSON.parse(line) as Record<string, unknown>;
    const offset = values.length;
    for (const column of columns) values.push(serialize(record[column.name], column.type));
    values.push(record[SYSTEM_COLUMNS.TIME_EXTRACTED] ?? null);
    tuples.push(`(${names.map((_, index) => `$${offset + index + 1}`).join(', ')})`);
    if (tuples.length >= rowsPerStatement) await send();
  }
  await send();
  return { rowsAffected };
}

const COLUMN_NAMES_SQL =
  'SELECT column_name FROM information_schema.columns ' +
  'WHERE table_schema::pg_catalog.name = $1 AND table_name::pg_catalog.name = $2 ' +
  'ORDER BY ordinal_position';

async function columnNames(
  client: PostgresPoolClientLike,
  schema: string,
  table: string
): Promise<string[]> {
  const result = await client.query(COLUMN_NAMES_SQL, [schema, table]);
  return result.rows.map((row) => String(row['column_name']));
}

/**
 * Publish one staged table in one transaction on one client. Returns undefined rows when the
 * staging table is already gone: an earlier publish committed it, or a discard dropped it.
 */
export async function publishStagingTable(
  client: PostgresPoolClientLike,
  unit: StagedTablePublish,
  assertOwnedTarget: (client: PostgresPoolClientLike) => Promise<void>
): Promise<LoadResult & { alreadyPublished?: boolean }> {
  const target = qualified(unit.schema, unit.table);
  const staging = qualified(unit.stagingSchema, unit.staging);
  await client.query('BEGIN');
  try {
    if (unit.created) {
      const exists = await client.query('SELECT to_regclass($1) AS table_oid', [staging]);
      if (exists.rows[0]?.['table_oid'] == null) {
        await client.query('COMMIT');
        return { rowsAffected: 0, alreadyPublished: true };
      }
      // Two publishes of one attempt never overlap, but a lock makes that a rule.
      await client.query(`LOCK TABLE ${staging} IN ACCESS EXCLUSIVE MODE`);
      if (unit.rows !== undefined) {
        // An UNLOGGED table that a crash or failover emptied still exists, and a rerun of one
        // attempt or an insert sent twice leaves extra rows: either way, publishing it would
        // delete the target's rows (full refresh) or load the wrong ones.
        const counted = await client.query(`SELECT count(*) AS staged FROM ${staging}`);
        const held = Number(counted.rows[0]?.['staged'] ?? 0);
        if (held !== unit.rows) {
          throw new Error(
            `The staging table ${unit.staging} holds ${held} rows, but the run staged ` +
              `${unit.rows}, so nothing was published. Discard this load and run it again.`
          );
        }
      }
    }
    await assertOwnedTarget(client);
    if (unit.created && unit.strategy === 'full_refresh') {
      await client.query(`DELETE FROM ${target}`);
    }
    if (unit.replace && unit.replace.values.length > 0) {
      const key = quotePostgresIdentifier(unit.replace.key);
      for (let index = 0; index < unit.replace.values.length; index += DELETE_BATCH_SIZE) {
        await client.query(`DELETE FROM ${target} WHERE ${key} = ANY($1)`, [
          unit.replace.values.slice(index, index + DELETE_BATCH_SIZE),
        ]);
      }
    }
    let rowsAffected = 0;
    if (unit.created) {
      const targetColumns = new Set(await columnNames(client, unit.schema, unit.table));
      const moved = (await columnNames(client, unit.stagingSchema, unit.staging)).filter(
        (name) => name !== SYSTEM_COLUMNS.LOADED_AT && targetColumns.has(name)
      );
      const list = moved.map(quotePostgresIdentifier).join(', ');
      const loadedAt = quotePostgresIdentifier(SYSTEM_COLUMNS.LOADED_AT);
      const inserted = await client.query(
        `INSERT INTO ${target} (${list}, ${loadedAt}) SELECT ${list}, NOW() FROM ${staging}`
      );
      rowsAffected = inserted.rowCount ?? 0;
      await client.query(`DROP TABLE ${staging}`);
    }
    await client.query('COMMIT');
    return { rowsAffected };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** One catalog query for the staged-mode staging tables of a schema. */
export async function listStagingTableNames(
  client: PostgresPoolClientLike,
  schema: string
): Promise<string[]> {
  const result = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE '\\_dogsled\\_stg\\_%'",
    [schema]
  );
  return result.rows.map((row) => String(row['table_name']));
}

export function dropStagingTableSql(
  ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>
): string {
  return `DROP TABLE IF EXISTS ${qualified(ref.stagingSchema, ref.staging)}`;
}
