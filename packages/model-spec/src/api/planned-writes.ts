/**
 * `listPlannedWrites` — every write one integration's run plan makes, in one
 * list, so a caller can check them against an allowed namespace.
 */

import type { RelationWriteTarget, SqlStatement, WriteTarget } from '../compiler/index.js';
import type { RunProjectIntegrationResult } from './run-project.js';

/** One write target and the statement that writes it. */
export interface PlannedWrite {
  modelName: string;
  sql: string;
  target: WriteTarget;
}

/** A `DROP ... CASCADE` of a relation, and the statement that runs it. */
export interface PlannedCascadeDrop {
  modelName: string;
  sql: string;
  target: RelationWriteTarget & { action: 'drop'; cascade: true };
}

/** A statement, a model or a part of the result whose writes Core does not know. */
export interface UnknownPlannedWrite {
  /** Absent when a whole result field is missing rather than one model. */
  modelName?: string;
  /** Present when the unknown write is a planned statement. */
  sql?: string;
  reason: string;
}

export interface PlannedWrites {
  /** Known writes, except `DROP ... CASCADE`, which is in `cascadeDrops`. */
  targets: PlannedWrite[];
  /**
   * Known `DROP ... CASCADE` statements. The named relation is dropped, and so
   * is every object that depends on it, in any schema; those dependents are not
   * listed. A caller that cannot allow that must refuse the run when this is
   * not empty.
   */
  cascadeDrops: PlannedCascadeDrop[];
  /** Refuse the run when this is not empty if every write must be known. */
  unknown: UnknownPlannedWrite[];
}

/**
 * Flatten an integration result's `schemaStatements`, `statements` and
 * `unknownWrites` into known targets, cascade drops and unknown writes, in run
 * order. The check fails closed: a statement without `writes`, or a result
 * without `schemaStatements` or `unknownWrites`, counts as unknown.
 *
 * Targets describe the DDL and DML Core generates around each model's SELECT.
 * They do not cover side effects of functions the model SQL calls, such as
 * PostgreSQL volatile functions, `nextval`, `dblink`, or external and remote
 * functions; the warehouse login's grants are the backstop for those.
 */
export function listPlannedWrites(
  result: Pick<RunProjectIntegrationResult, 'statements' | 'schemaStatements' | 'unknownWrites'>
): PlannedWrites {
  const planned: PlannedWrites = { targets: [], cascadeDrops: [], unknown: [] };
  const add = (statement: SqlStatement): void => {
    const writes = statement.writes;
    if (writes?.status === 'known') {
      for (const target of writes.targets) {
        const entry = { modelName: statement.modelName, sql: statement.sql };
        if (isCascadeDrop(target)) planned.cascadeDrops.push({ ...entry, target });
        else planned.targets.push({ ...entry, target });
      }
      return;
    }
    planned.unknown.push({
      modelName: statement.modelName,
      sql: statement.sql,
      reason: writes?.reason ?? 'The statement does not declare its writes.',
    });
  };
  if (result.schemaStatements === undefined) {
    planned.unknown.push({
      reason:
        'The result has no schemaStatements, so the schema statements of the run are not known.',
    });
  }
  for (const statement of result.schemaStatements ?? []) add(statement);
  for (const statement of result.statements) add(statement);
  if (result.unknownWrites === undefined) {
    planned.unknown.push({
      reason:
        'The result has no unknownWrites, so writes made outside its statements are not known.',
    });
  }
  for (const model of result.unknownWrites ?? []) {
    planned.unknown.push({ modelName: model.modelName, reason: model.reason });
  }
  return planned;
}

function isCascadeDrop(target: WriteTarget): target is PlannedCascadeDrop['target'] {
  return target.kind === 'relation' && target.action === 'drop' && target.cascade === true;
}
