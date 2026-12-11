import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Writable } from 'node:stream';
import type { Command } from 'commander';

import {
  CommandError,
  destinationLoadStrategy,
  type LoadStrategy,
  VectorColumnPlanSchema,
  VectorColumnRequestSchema,
  PROTOCOL_VERSION,
  VECTOR_COLUMN_PREPARED_EVENT,
  type VectorColumnPrepared,
  type LogMessage,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import { sanitizeSchemaName, sanitizeTableName } from '../runtime/destinations/database.js';
import type { DatabaseDestination } from '../runtime/destinations/database.js';
import { createLogger } from '../runtime/logger.js';
import {
  VECTOR_COLUMN_DIALECTS,
  VECTOR_COLUMN_RULES,
  type VectorColumnDialect,
} from '../runtime/vector-columns/dialects.js';
import { VectorLabelStore } from '../runtime/vector-columns/labels.js';
import { planVectorColumns } from '../runtime/vector-columns/plan.js';
import type { LoaderConfig } from '../schemas/config.js';
import {
  createDefaultDatabaseDestination,
  isDatabaseDestConfig,
  type DatabaseDestConfig,
} from './run-database-destination.js';
import { handleRunError } from './run-errors.js';
import { refuseColumnChanges } from '../runtime/vector-columns/column-changes.js';
import { addLoadOptions } from './run-options.js';
import { resolveRunConfig, resolveRunOptions } from './run-reconciliation.js';
import {
  resolveStreamStrategyOverrides,
  resolveStreamTableOwnershipMarkerOverrides,
} from './stream-overrides.js';

/** The destinations that keep vector column labels. */
export const VECTOR_LABEL_DESTINATIONS: readonly VectorColumnDialect[] = VECTOR_COLUMN_DIALECTS;

/** The destination names as a list for a message, such as `snowflake, bigquery, postgres`. */
export const VECTOR_LABEL_DESTINATION_LIST = VECTOR_LABEL_DESTINATIONS.join(', ');

/** The schema or dataset that holds a database destination's tables. */
export function databaseTargetSchema(config: DatabaseDestConfig): string {
  if (!isVectorLabelDestination(config.dest)) throw notSupported(config.dest);
  const option = VECTOR_COLUMN_RULES[config.dest].schemaOption;
  return sanitizeSchemaName((config as unknown as Record<string, string>)[option]!);
}

function isVectorLabelDestination(dest: string): dest is VectorColumnDialect {
  return (VECTOR_LABEL_DESTINATIONS as readonly string[]).includes(dest);
}

function notSupported(dest: string): CommandError {
  return new CommandError(
    `Vector column labels need a ${VECTOR_LABEL_DESTINATION_LIST} destination, not ${dest}.`,
    2
  );
}

/**
 * The table a stream loads into: its `--stream-table` override, else the table prefix plus the
 * stream. `load run` names tables the same way.
 */
export function destinationTableNamer(
  config: Pick<DatabaseDestConfig, 'tablePrefix' | 'streamTables'>
): (stream: string) => string {
  const overrides = new Map(Object.entries(config.streamTables ?? {}));
  const prefix = config.tablePrefix ?? '';
  return (stream) => sanitizeTableName(overrides.get(stream) ?? prefix + stream);
}

/**
 * The destination side of each table's load strategy, as `load run` resolves it from the same
 * options: the stream's override, else the run's `--load-strategy`.
 */
export function destinationStrategies(
  config: Pick<
    DatabaseDestConfig,
    'tablePrefix' | 'streamTables' | 'loadStrategy' | 'streamLoadStrategies'
  >
): (table: string) => LoadStrategy | null {
  const overrides = resolveStreamStrategyOverrides(
    config.streamLoadStrategies,
    destinationTableNamer(config)
  );
  return (table) => destinationLoadStrategy(overrides.get(table), config.loadStrategy);
}

/**
 * Whether a table has an ownership marker, as `load run` resolves it from the same options. A
 * full refresh makes no column change to such a table.
 */
export function ownedTables(
  config: Pick<DatabaseDestConfig, 'tablePrefix' | 'streamTables'> & {
    streamTableOwnershipMarkers?: Record<string, string> | undefined;
  }
): (table: string) => boolean {
  const markers = resolveStreamTableOwnershipMarkerOverrides(
    config.streamTableOwnershipMarkers,
    destinationTableNamer(config)
  );
  return (table) => markers.has(table);
}

/** The label store of a destination that keeps labels. */
export function vectorLabelStore(
  config: DatabaseDestConfig,
  destination: DatabaseDestination
): VectorLabelStore {
  if (!isVectorLabelDestination(config.dest)) {
    throw notSupported(config.dest);
  }
  const sql = destination.vectorColumnSql?.();
  if (!sql) throw notSupported(config.dest);
  return new VectorLabelStore(sql);
}

export interface VectorLabelsDependencies {
  createDatabaseDestination?: (config: DatabaseDestConfig) => DatabaseDestination;
  stdout?: Writable;
  stderr?: Writable;
  queryTag?: string;
}

/**
 * Read the labels of a run's vector columns, decide which columns take vectors, and print
 * the plan as one JSON line. It writes no label and no table.
 */
export async function runVectorLabels(
  config: LoaderConfig,
  request: VectorColumnRequest,
  dependencies: VectorLabelsDependencies = {}
): Promise<VectorColumnPlan> {
  if (!isDatabaseDestConfig(config)) throw notSupported(config.dest);
  const schema = databaseTargetSchema(config);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dogsled-vector-labels-'));
  const destination =
    dependencies.createDatabaseDestination?.(config) ??
    (await createDefaultDatabaseDestination(config, {
      tempDir,
      logger: createLogger(dependencies.stderr ?? process.stderr, config.logFormat),
      queryTag: dependencies.queryTag,
    }));
  try {
    const store = vectorLabelStore(config, destination);
    // Connects as a load does; like a load, it can create a missing schema or dataset.
    await destination.initialize();
    const plan = await planVectorColumns(
      store,
      schema,
      request,
      destinationTableNamer(config),
      destinationStrategies(config),
      ownedTables(config)
    );
    await refuseColumnChanges(store, schema, plan);
    (dependencies.stdout ?? process.stdout).write(`${JSON.stringify(plan)}\n`);
    return plan;
  } finally {
    await destination.close().catch(() => undefined);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function readJsonFile(file: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch (error) {
    throw new CommandError(
      `Unable to read the ${what}: ${error instanceof Error ? error.message : String(error)}`,
      2
    );
  }
}

/** Read the vector column plan a pipeline run passes with `--vector-plan`. */
export async function readVectorPlanFile(file: string): Promise<VectorColumnPlan> {
  const result = VectorColumnPlanSchema.safeParse(await readJsonFile(file, 'vector column plan'));
  if (!result.success) throw new CommandError('The vector column plan is not valid.', 2);
  return result.data;
}

export function registerVectorLabelsCommand(program: Command): void {
  addLoadOptions(
    program
      .command('vector-labels')
      .description(
        'Internal step of a pipeline run with vector column instructions: read the labels of its vector columns and print which take vectors (' +
          VECTOR_LABEL_DESTINATION_LIST +
          ')'
      )
  )
    .requiredOption(
      '--vector-request <path>',
      'JSON file with the vector columns and host instructions'
    )
    .action(async (options: Record<string, unknown>, command: Command) => {
      try {
        const parsed = VectorColumnRequestSchema.safeParse(
          await readJsonFile(String(options['vectorRequest']), 'vector column request')
        );
        if (!parsed.success) throw new CommandError('The vector column request is not valid.', 2);
        const config = await resolveRunConfig(resolveRunOptions({ ...options }, command));
        await runVectorLabels(config, parsed.data, {
          queryTag: options['queryTag'] as string | undefined,
        });
      } catch (error) {
        handleRunError(error, options['logFormat'] === 'json' ? 'json' : 'text');
      }
    });
}

/**
 * Tell the pipeline that a planned vector column's table is prepared and its label checked,
 * so the run's report can say what the warehouse holds.
 */
export function writeVectorColumnPrepared(
  stderr: Writable,
  entry: VectorColumnPlanEntry,
  move?: VectorColumnPrepared['move'],
  fullRefresh?: boolean
): void {
  const message: LogMessage = {
    _v: PROTOCOL_VERSION,
    type: 'LOG',
    level: 'info',
    message: `Vector column "${entry.column}" of table "${entry.table}" is ready (label ${entry.label})`,
    time: new Date().toISOString(),
    event: VECTOR_COLUMN_PREPARED_EVENT,
    attributes: {
      table: entry.table,
      column: entry.column,
      ...(move ? { move } : {}),
      ...(fullRefresh === undefined ? {} : { fullRefresh }),
    },
  };
  stderr.write(`${JSON.stringify(message)}\n`);
}
