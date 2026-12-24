/**
 * Test-only oracle: read the write targets out of the SQL shapes Core emits,
 * so tests can check that each statement's declared `writes` match its SQL.
 * It knows Core's own statement shapes only, and throws on anything else, so
 * a new statement shape fails the tests until the oracle and its declared
 * writes are both taught about it.
 */

import { formatRelationName } from '../../src/compiler/write-targets.js';
import { quoteIdentifier, type SupportedDialect } from '../../src/compiler/dialect.js';
import { executeImmediateScript } from './snowflake-script.js';

import type { StatementWrites, WriteTarget } from '../../src/compiler/write-targets.js';

/** One write, with the target's name as quoted SQL. */
export interface SqlWrite {
  action: string;
  /** `table`, `view`, ... for relations; `namespace` for schemas and databases. */
  objectType: string;
  name: string;
  /** A `DROP ... CASCADE`. */
  cascade?: true;
}

const IDENT = String.raw`(?:"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60)`;
const FQ = String.raw`${IDENT}(?:\.${IDENT})*`;

const OBJECT_TYPES: Record<string, string> = {
  TABLE: 'table',
  VIEW: 'view',
  'MATERIALIZED VIEW': 'materialized_view',
  'DYNAMIC TABLE': 'dynamic_table',
};
const OBJECT = '(TABLE|VIEW|MATERIALIZED VIEW|DYNAMIC TABLE)';

type Rule = [RegExp, (match: RegExpExecArray, sql: string) => SqlWrite[]];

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
export function writesInSql(sql: string): SqlWrite[] {
  // A config-drift DROP carries a leading diagnostic comment.
  const statement = sql.replace(/^(?:--[^\n]*\n)+/, '');
  if (statement.startsWith("EXECUTE IMMEDIATE '")) {
    const script = executeImmediateScript(statement);
    const body = SNOWFLAKE_SCRIPT.exec(script);
    if (!body) throw new Error(`Unknown Snowflake script shape:\n${script}`);
    return body[1]!
      .split(/^(?=DELETE FROM |INSERT INTO )/m)
      .flatMap((part) => writesInSql(part.trimEnd()));
  }
  for (const [pattern, toWrites] of RULES) {
    const match = pattern.exec(statement);
    if (match) return toWrites(match, statement);
  }
  throw new Error(`Unknown statement shape:\n${sql}`);
}

/** Declared writes in the oracle's shape. */
export function declaredWrites(writes: StatementWrites, dialect: SupportedDialect): SqlWrite[] {
  if (writes.status !== 'known') throw new Error(`Writes are unknown: ${writes.reason}`);
  return writes.targets.map((target) => toSqlWrite(target, dialect));
}

function toSqlWrite(target: WriteTarget, dialect: SupportedDialect): SqlWrite {
  switch (target.kind) {
    case 'relation':
      return {
        action: target.action,
        objectType: target.objectType,
        name: formatRelationName(target, dialect),
        ...(target.cascade ? { cascade: true as const } : {}),
      };
    case 'schema':
      return {
        action: target.action,
        objectType: 'namespace',
        name: [target.database, target.schema]
          .filter((part): part is string => part !== undefined)
          .map((part) => quoteIdentifier(part, dialect))
          .join('.'),
      };
    case 'database':
      return {
        action: target.action,
        objectType: 'namespace',
        name: quoteIdentifier(target.database, dialect),
      };
  }
}

function lastIdentifier(fq: string): string {
  const match = new RegExp(`${IDENT}$`).exec(fq);
  if (!match) throw new Error(`No identifier at the end of ${fq}`);
  return match[0];
}
