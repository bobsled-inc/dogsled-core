import { DuckDBInstance, type DuckDBValue } from '@duckdb/node-api';

/** Runs one query. Pass paths and other values in `values` as `$1`, `$2`, ... rather than in `sql`. */
export async function queryPersistentDb(
  dbPath: string,
  sql: string,
  values?: DuckDBValue[]
): Promise<Record<string, unknown>[]> {
  const instance = await DuckDBInstance.create(dbPath);
  const connection = await instance.connect();

  try {
    const reader = await connection.runAndReadAll(sql, values);
    return reader.getRowObjectsJS() as Record<string, unknown>[];
  } finally {
    connection.disconnectSync();
    instance.closeSync();
  }
}
