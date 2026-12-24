/**
 * `listPlannedWrites` — every write one integration's run plan makes, in one
 * list, so a caller can check them against an allowed namespace.
 */

import type { SqlStatement, WriteTarget } from '../compiler/index.js';
import type { RunProjectIntegrationResult } from './run-project.js';

/** One write target and the statement that writes it. */
export interface PlannedWrite {
  modelName: string;
  sql: string;
  target: WriteTarget;
}

/** A statement or model whose writes Core does not know. */
export interface UnknownPlannedWrite {
  modelName: string;
  /** Present when the unknown write is a planned statement. */
  sql?: string;
  reason: string;
}

export interface PlannedWrites {
  targets: PlannedWrite[];
  /** Refuse the run when this is not empty if every write must be known. */
  unknown: UnknownPlannedWrite[];
}

/**
 * Flatten an integration result's `schemaStatements`, `statements` and
 * `unknownWrites` into known targets and unknown writes, in run order. A
 * statement without `writes` counts as unknown, so the check fails closed.
 */
export function listPlannedWrites(
  result: Pick<RunProjectIntegrationResult, 'statements' | 'schemaStatements' | 'unknownWrites'>
): PlannedWrites {
  const planned: PlannedWrites = { targets: [], unknown: [] };
  const add = (statement: SqlStatement): void => {
    const writes = statement.writes;
    if (writes?.status === 'known') {
      for (const target of writes.targets) {
        planned.targets.push({ modelName: statement.modelName, sql: statement.sql, target });
      }
      return;
    }
    planned.unknown.push({
      modelName: statement.modelName,
      sql: statement.sql,
      reason: writes?.reason ?? 'The statement does not declare its writes.',
    });
  };
  for (const statement of result.schemaStatements ?? []) add(statement);
  for (const statement of result.statements) add(statement);
  for (const model of result.unknownWrites ?? []) {
    planned.unknown.push({ modelName: model.modelName, reason: model.reason });
  }
  return planned;
}
