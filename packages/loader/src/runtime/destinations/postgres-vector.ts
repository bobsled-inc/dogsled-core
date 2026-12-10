/**
 * The pgvector extension on PostgreSQL. Some services install it in a schema of its own, such as
 * `extensions`, that the role's search path does not include, so a bare `vector(3)` fails with
 * `type "vector" does not exist`. The loader reads the extension's schema from the catalog and
 * writes the type with it.
 */

/** The schema that holds the pgvector extension, or no row when the database has none. */
export const VECTOR_EXTENSION_SCHEMA_SQL =
  'SELECT n.nspname::pg_catalog.text AS schema FROM pg_catalog.pg_extension e ' +
  'JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace ' +
  "WHERE e.extname = 'vector'";

/** The version the server offers for the extension, or no row when it is not installed there. */
export const VECTOR_EXTENSION_AVAILABLE_SQL =
  "SELECT default_version::pg_catalog.text AS version FROM pg_catalog.pg_available_extensions WHERE name = 'vector'";

// `format_type` writes the schema of a type that the search path does not show, quoted when it
// needs quotes: `vector(3)`, `extensions.vector(3)` or `"Ext Schema".vector(3)`.
const VECTOR_TYPE = /^(?:(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)\.)?vector(?:\(\s*(\d+)\s*\))?$/i;

/**
 * The type and length of a pgvector column type, with the schema left out: `VECTOR(3)`, or
 * `VECTOR` when it has no length. `undefined` for any other type.
 */
export function vectorTypeShape(type: string): string | undefined {
  const match = VECTOR_TYPE.exec(type.trim());
  if (!match) return undefined;
  return match[1] === undefined ? 'VECTOR' : `VECTOR(${match[1]})`;
}

/** Read the extension's schema with `query`, which runs one statement and returns its rows. */
export async function readVectorExtensionSchema(
  query: (sql: string) => Promise<ReadonlyArray<Record<string, unknown>>>
): Promise<string | undefined> {
  const rows = await query(VECTOR_EXTENSION_SCHEMA_SQL);
  const schema = rows[0]?.['schema'];
  return typeof schema === 'string' ? schema : undefined;
}
