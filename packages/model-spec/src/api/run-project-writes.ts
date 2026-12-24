/**
 * Write-target helpers for `runProject` plans: the result fields that list
 * writes outside `statements`, and the writes of a config-drift DROP.
 */

import { buildFqNameWithDatabase } from '../compiler/dialect.js';
import {
  ambiguousNamespaceReason,
  knownWrites,
  objectTypeForMaterialization,
  relationTarget,
  resolveRelationName,
  unknownWrites,
  withinIdentifierLimits,
  type RelationName,
} from '../compiler/write-targets.js';

import type {
  ModelRunState,
  SqlStatement,
  StatementWrites,
  SupportedDialect,
} from '../compiler/index.js';
import type { PlannedPublishedModel } from './run-project-helpers.js';

/** A planned statement. `writes` is required so no plan step can omit it. */
export type PlannedStatement = SqlStatement & { writes: StatementWrites };

/** A model whose writes Core does not list. */
export interface UnknownModelWrites {
  modelName: string;
  reason: string;
}

export interface PlanWriteFields {
  schemaStatements: SqlStatement[];
  unknownWrites: UnknownModelWrites[];
}

/** The write fields every integration result built from a plan carries. */
export function buildPlanWriteFields(
  schemaStatements: PlannedStatement[],
  publishedModels: PlannedPublishedModel[]
): PlanWriteFields {
  return {
    schemaStatements,
    unknownWrites: publishedModels.map((model) => ({
      modelName: model.node.name,
      reason: `Published to integration "${model.targetHandle}" by the host publisher, which stages inputs and writes the target; Core does not list those writes.`,
    })),
  };
}

/**
 * A config-drift recreate drops the relation named in the prior run state.
 * Core knows that name only when the state's `priorFqName` is exactly the name
 * it would build from the state's own target schema and database; any other
 * value came from outside this run, so its writes are unknown.
 */
export function configDriftDropWrites(
  previous: ModelRunState,
  current: RelationName,
  modelName: string,
  dialect: SupportedDialect
): StatementWrites {
  const objectType = objectTypeForMaterialization(previous.materialization);
  if (previous.priorFqName === undefined) {
    return knownWrites(relationTarget(current, 'drop', objectType));
  }
  if (previous.targetSchema !== undefined) {
    const prior = priorRelation(previous.targetSchema, modelName, dialect, previous.targetDatabase);
    if (prior?.fqName === previous.priorFqName) {
      return knownWrites(relationTarget(prior.relation, 'drop', objectType));
    }
  }
  return unknownWrites(
    "Drops the relation named by priorFqName in the supplied run state, which does not match the state's target schema and database."
  );
}

/**
 * The relation the prior state's target schema and database name, and its SQL
 * as `runProject` renders it. Undefined when the state's values are not valid
 * identifiers for the dialect: the drop is then unknown rather than a planning
 * error.
 */
function priorRelation(
  schema: string,
  modelName: string,
  dialect: SupportedDialect,
  database: string | undefined
): { relation: RelationName; fqName: string } | undefined {
  if (ambiguousNamespaceReason(schema, dialect, database) !== undefined) return undefined;
  try {
    return {
      relation: resolveRelationName(schema, modelName, dialect, database),
      fqName: buildFqNameWithDatabase(schema, modelName, dialect, database),
    };
  } catch {
    return undefined;
  }
}

/**
 * The writes of a statement in a namespace: unknown when the namespace is an
 * ambiguous BigQuery path, and unknown when an identifier is long enough for
 * the dialect to truncate it.
 */
export function namespaceWrites(
  schema: string,
  dialect: SupportedDialect,
  database: string | undefined,
  writes: StatementWrites
): StatementWrites {
  const reason = ambiguousNamespaceReason(schema, dialect, database);
  return reason === undefined ? withinIdentifierLimits(writes, dialect) : unknownWrites(reason);
}
