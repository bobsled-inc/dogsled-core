/**
 * Test-only oracle: read the write targets out of the SQL shapes Core emits,
 * so tests can check that each statement's declared `writes` match its SQL.
 * It knows Core's own statement shapes only, and throws on anything else, so
 * a new statement shape fails the tests until the oracle and its declared
 * writes are both taught about it.
 *
 * Names are compared part by part as the warehouse reads them: quotes removed,
 * escapes undone, and BigQuery's dotted backtick paths split. Declared targets
 * are compared by their literal values, never re-rendered, so a missing case
 * fold or a wrong split shows up as a mismatch.
 */

import { getCanonicalDialect, type SupportedDialect } from '../../src/compiler/dialect.js';
import { executeImmediateScript } from './snowflake-script.js';

import type { StatementWrites, WriteTarget } from '../../src/compiler/write-targets.js';

/** One write, with the target's name as the identifiers the warehouse reads. */
export interface SqlWrite {
  action: string;
  /** `table`, `view`, ... for relations; `namespace` for schemas and databases. */
  objectType: string;
  parts: string[];
  /** A `DROP ... CASCADE`. */
  cascade?: true;
}

/** A write with the target's name still as quoted SQL. */
type QuotedWrite = Omit<SqlWrite, 'parts'> & { name: string };

const IDENT = String.raw`(?:"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60)`;
const FQ = String.raw`${IDENT}(?:\.${IDENT})*`;

const OBJECT_TYPES: Record<string, string> = {
  TABLE: 'table',
  VIEW: 'view',
  'MATERIALIZED VIEW': 'materialized_view',
  'DYNAMIC TABLE': 'dynamic_table',
};
const OBJECT = '(TABLE|VIEW|MATERIALIZED VIEW|DYNAMIC TABLE)';

type Rule = [RegExp, (match: RegExpExecArray, sql: string) => QuotedWrite[]];

const RULES: Rule[] = [
  [
    new RegExp(`^CREATE OR REPLACE ${OBJECT} (${FQ})`),
    (m) => [{ action: 'replace', objectType: OBJECT_TYPES[m[1]!]!, name: m[2]! }],
  ],
  [
    new RegExp(`^CREATE ${OBJECT} (${FQ})`),
    (m) => [{ action: 'create', objectType: OBJECT_TYPES[m[1]!]!, name: m[2]! }],
  ],
  [
    new RegExp(`^DROP ${OBJECT} IF EXISTS (${FQ})( CASCADE)?;$`),
    (m) => [
      {
        action: 'drop',
        objectType: OBJECT_TYPES[m[1]!]!,
        name: m[2]!,
        ...(m[3] ? { cascade: true as const } : {}),
      },
    ],
  ],
  [
    new RegExp(`^ALTER TABLE (?:IF EXISTS )?(${FQ}) RENAME TO (${IDENT});$`),
    (m) => {
      const from = m[1]!;
      const prefix = from.slice(0, from.length - lastIdentifier(from).length);
      return [
        { action: 'alter', objectType: 'table', name: from },
        { action: 'create', objectType: 'table', name: `${prefix}${m[2]!}` },
      ];
    },
  ],
  [
    new RegExp(`^INSERT INTO (${FQ})`),
    (m, sql) => [
      { action: 'insert', objectType: 'table', name: m[1]! },
      ...(/\nON DUPLICATE KEY UPDATE /.test(sql)
        ? [{ action: 'update', objectType: 'table', name: m[1]! }]
        : []),
    ],
  ],
  [
    new RegExp(`^MERGE INTO (${FQ}) AS target\n`),
    (m) => [{ action: 'merge', objectType: 'table', name: m[1]! }],
  ],
  [
    new RegExp(`^DELETE FROM (${FQ}) WHERE `),
    (m) => [{ action: 'delete', objectType: 'table', name: m[1]! }],
  ],
  [
    new RegExp(`^UPDATE (${FQ}) t\n`),
    (m) => [{ action: 'update', objectType: 'table', name: m[1]! }],
  ],
  [
    new RegExp(`^CREATE SCHEMA IF NOT EXISTS (${FQ})$`),
    (m) => [{ action: 'create', objectType: 'namespace', name: m[1]! }],
  ],
  [/^(?:BEGIN|COMMIT|START TRANSACTION);$/, () => []],
];

const SNOWFLAKE_SCRIPT =
  /^BEGIN\nBEGIN TRANSACTION;\n([\s\S]*)\nCOMMIT;\nEXCEPTION WHEN OTHER THEN ROLLBACK; RAISE;\nEND;$/;

/** The writes in one statement Core generated. Throws on an unknown shape. */
export function writesInSql(sql: string, dialect: SupportedDialect): SqlWrite[] {
  return quotedWritesInSql(sql).map(({ name, ...write }) => ({
    ...write,
    parts: relationParts(name, dialect),
  }));
}

function quotedWritesInSql(sql: string): QuotedWrite[] {
  // A config-drift DROP carries a leading diagnostic comment.
  const statement = sql.replace(/^(?:--[^\n]*\n)+/, '');
  if (statement.startsWith("EXECUTE IMMEDIATE '")) {
    const script = executeImmediateScript(statement);
    const body = SNOWFLAKE_SCRIPT.exec(script);
    if (!body) throw new Error(`Unknown Snowflake script shape:\n${script}`);
    return body[1]!
      .split(/^(?=DELETE FROM |INSERT INTO )/m)
      .flatMap((part) => quotedWritesInSql(part.trimEnd()));
  }
  for (const [pattern, toWrites] of RULES) {
    const match = pattern.exec(statement);
    if (match) return toWrites(match, statement);
  }
  throw new Error(`Unknown statement shape:\n${sql}`);
}

/** Declared writes in the oracle's shape, from their literal values. */
export function declaredWrites(writes: StatementWrites): SqlWrite[] {
  if (writes.status !== 'known') throw new Error(`Writes are unknown: ${writes.reason}`);
  return writes.targets.map(toSqlWrite);
}

function toSqlWrite(target: WriteTarget): SqlWrite {
  const defined = (values: Array<string | undefined>): string[] =>
    values.filter((part): part is string => part !== undefined);
  switch (target.kind) {
    case 'relation':
      return {
        action: target.action,
        objectType: target.objectType,
        parts: defined([target.database, target.schema, target.name]),
        ...(target.cascade ? { cascade: true as const } : {}),
      };
    case 'schema':
      return {
        action: target.action,
        objectType: 'namespace',
        parts: defined([target.database, target.schema]),
      };
    case 'database':
      return { action: target.action, objectType: 'namespace', parts: [target.database] };
  }
}

/**
 * The identifiers a quoted SQL name such as `"DB"."S"."T"` names, unquoted and
 * unescaped. BigQuery reads a dotted backtick identifier as a path, so its
 * parts are split on dots.
 */
export function relationParts(name: string, dialect: SupportedDialect): string[] {
  const parts: string[] = [];
  const ident = new RegExp(`(${IDENT})(\\.|$)`, 'y');
  for (;;) {
    const match = ident.exec(name);
    if (!match) throw new Error(`Not a quoted SQL name: ${name}`);
    const quoted = match[1]!;
    const quote = quoted[0]!;
    const unquoted = quoted.slice(1, -1).replaceAll(quote + quote, quote);
    const splitPath = getCanonicalDialect(dialect) === 'bigquery' && quote === '`';
    parts.push(...(splitPath ? unquoted.split('.') : [unquoted]));
    if (match[2] === '') return parts;
  }
}

function lastIdentifier(fq: string): string {
  const match = new RegExp(`${IDENT}$`).exec(fq);
  if (!match) throw new Error(`No identifier at the end of ${fq}`);
  return match[0];
}
