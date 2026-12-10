import {
  connectHostEmbedding,
  HostEmbeddingError,
  type HostEmbeddingConnection,
  type HostEmbeddingOptions,
} from '@bobsled-inc/ai';
import {
  CommandError,
  EXIT_VALIDATION,
  labelStateEmbeds,
  nextColumnName,
  PROTOCOL_VERSION,
  requireHostEmbeddingEnv,
  VECTOR_COLUMN_EVENT,
  vectorMoveEntry,
  vectorMoveLoadShape,
  vectorMoveMode,
  type JsonObject,
  type LogMessage,
  type VectorColumnNullReason,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnReport,
  type VectorMoveMode,
} from '@bobsled-inc/protocol';

import type { HostEmbedConfig } from '../config.js';
import { truncateToCharacters, type HostTextRules } from '../runtime/embedding-text.js';
import { outputColumnName } from '../output-column.js';
import type { VectorColumns, VectorColumnState } from '../runtime/vector-columns.js';
import type { EmbedStage } from './host-stage.js';

/** The code that counts a text whose vector is null because its column's model was refused. */
export const MODEL_UNAVAILABLE_REJECTION = 'model_unavailable';

/** The text that proves a model before a full refresh drops a column. */
const PROBE_TEXT = 'Dogsled embedding check.';

/** Errors that mean the host would not embed with the requested model. */
const MODEL_REFUSALS = new Set(['model_unavailable', 'model_mismatch', 'model_changed']);

function key(stream: string, column: string): string {
  return `${stream}\u0000${column}`;
}

function isModelRefusal(error: unknown): boolean {
  return error instanceof HostEmbeddingError && MODEL_REFUSALS.has(error.code);
}

/**
 * Each plan entry names one configured vector column, once. A configured column without an
 * entry belongs to a stream the run doesn't load; its SCHEMA is refused if it arrives.
 */
function planEntries(
  config: HostEmbedConfig,
  plan: VectorColumnPlan
): Map<string, VectorColumnPlanEntry> {
  const entries = new Map<string, VectorColumnPlanEntry>();
  for (const entry of plan.columns) {
    const entryKey = key(entry.stream, entry.column);
    if (entries.has(entryKey)) {
      throw new CommandError(
        `The vector column plan names column "${entry.column}" of stream "${entry.stream}" twice.`,
        EXIT_VALIDATION
      );
    }
    entries.set(entryKey, entry);
  }
  for (const entry of entries.values()) {
    // A working column takes the same text as the column it belongs to.
    const column = entry.role === 'next' ? entry.baseColumn : entry.column;
    if (entry.role === 'next' && (!column || entry.column !== nextColumnName(column))) {
      throw new CommandError(
        'The vector column plan names a working column of another column.',
        EXIT_VALIDATION
      );
    }
    const configured = (
      Object.hasOwn(config.streams, entry.stream) ? config.streams[entry.stream]! : []
    ).some(
      (field) =>
        field.field === entry.sourceColumn && outputColumnName(field.field, field.as) === column
    );
    if (!configured) {
      throw new CommandError(
        'The vector column plan names a column that the embed config does not embed.',
        EXIT_VALIDATION
      );
    }
  }
  return entries;
}

function nullReasonOf(entry: VectorColumnPlanEntry): VectorColumnNullReason | null {
  if (entry.label === 'mismatch') return 'model_mismatch';
  if (entry.label === 'missing') return entry.foreignComment ? 'foreign_comment' : 'label_missing';
  return null;
}

function describe(
  report: VectorColumnReport,
  entry: VectorColumnPlanEntry,
  target?: VectorColumnState
): string {
  const where = `Vector column "${report.column}" of table "${report.table}"`;
  // Only a column that a full refresh can rebuild: not one of a table with an ownership marker.
  const rebuildAdvice = entry.fullRefresh?.rebuilt
    ? '. A full refresh would build the column again with the instructed model'
    : '';
  switch (report.nullReason) {
    case null: {
      const embedded =
        `${where} uses model "${report.model}" (label ${report.label}): ` +
        `${report.rowsEmbedded} rows embedded`;
      switch (report.rebuilt) {
        case undefined:
          return embedded;
        case 'label_missing':
          return `${embedded}. The column had no Dogsled label, so this full refresh dropped it and built it again with this model`;
        case 'model_mismatch':
          return `${embedded}. The column was labelled with another model or length, so this full refresh dropped it and built it again with this model`;
        case 'foreign_comment':
          return `${embedded}. The column had a comment that Dogsled didn't write, so this full refresh dropped the column with that comment and built it again with this model`;
      }
    }
    case 'model_mismatch':
      return (
        `${where} is labelled with model "${report.foundLabel?.model}" and ` +
        `${report.foundLabel?.dimensions} dimensions, not "${report.model}" and ` +
        `${report.dimensions}, so ${report.rowsWithoutVector} rows have null vectors` +
        rebuildAdvice
      );
    case 'label_missing':
      return (
        `${where} has no Dogsled label, so ${report.rowsWithoutVector} rows have null vectors. ` +
        'Adopt it to label it with the instructed model, only if that model made every vector in it' +
        rebuildAdvice
      );
    case 'foreign_comment':
      return (
        `${where} has a comment that Dogsled didn't write, so ${report.rowsWithoutVector} rows ` +
        'have null vectors. Dogsled never overwrites that comment with a label' +
        rebuildAdvice
      );
    case 'model_unavailable':
      return (
        `${where} uses model "${report.model}", which the host could not embed with, so ` +
        `${report.rowsWithoutVector} rows have null vectors and no other model was used`
      );
    case 'moving': {
      const moving =
        `${where} is moving to model "${entry.move?.targetModel}", so ` +
        `${report.rowsWithoutVector} new rows have null vectors here and get the target model ` +
        'in its working column';
      if (target?.nullReason) {
        return (
          `${moving}, but the host ${target.nullReason === 'model_unavailable' ? 'could not embed with that model' : "gave that model's vectors another length"}, ` +
          `so ${target.rowsWithoutVector} rows have null vectors there too. A full refresh now ` +
          'would stop before it changes the table'
        );
      }
      if (target && target.rowsRefused > 0) {
        return `${moving}; the host refused ${target.rowsRefused} of those texts`;
      }
      return moving;
    }
    case 'dimensions_mismatch':
      return (
        `${where} needs ${report.dimensions} dimensions, but the host's model ` +
        `"${report.model}" has another length, so ${report.rowsWithoutVector} rows have null vectors`
      );
    default: {
      const unexpected: never = report.nullReason;
      throw new Error(`Unknown null reason: ${String(unexpected)}`);
    }
  }
}

/**
 * Ask the host for each instructed model, once per model and before any SCHEMA is written.
 * A column whose label doesn't match, or whose model the host refuses, gets null vectors; any
 * other failure stops the run, as it does without instructions.
 */
export async function prepareVectorStage(
  config: HostEmbedConfig,
  plan: VectorColumnPlan,
  env: Record<string, string | undefined>,
  options: Omit<HostEmbeddingOptions, 'url' | 'token' | 'model'> = {}
): Promise<EmbedStage & { vectorColumns: VectorColumns }> {
  const entries = planEntries(config, plan);
  const endpoint = requireHostEmbeddingEnv(env);
  const connections = new Map<string, HostEmbeddingConnection | undefined>();
  /** Models the host refused while rows were embedded: a later column must not trust them. */
  const refusedModels = new Set<string>();
  const connect = async (model: string): Promise<HostEmbeddingConnection | undefined> => {
    if (connections.has(model)) return connections.get(model);
    let connection: HostEmbeddingConnection | undefined;
    try {
      connection = await connectHostEmbedding({ ...options, ...endpoint, model });
    } catch (error) {
      if (!isModelRefusal(error)) throw error;
    }
    connections.set(model, connection);
    return connection;
  };

  /** A column's state as an entry plans it; `moving` when its working column takes the target. */
  const stateFor = async (
    entry: VectorColumnPlanEntry,
    moving = false
  ): Promise<VectorColumnState> => {
    let nullReason = nullReasonOf(entry);
    let provider = 'host';
    let hostText: HostTextRules = {};
    if (labelStateEmbeds(entry.label)) {
      const connection = await connect(entry.model);
      if (!connection || refusedModels.has(entry.model)) nullReason = 'model_unavailable';
      else if (connection.model.dimensions !== entry.dimensions) nullReason = 'dimensions_mismatch';
      else {
        provider = connection.model.provider;
        hostText = { maxCharacters: connection.limits.maxInputCharacters };
      }
    }
    return {
      entry,
      provider,
      model: entry.model,
      dimensions: entry.dimensions,
      hostText,
      usable: nullReason === null && !moving,
      nullReason: moving ? 'moving' : nullReason,
      rowsEmbedded: 0,
      rowsRefused: 0,
      rowsWithoutVector: 0,
      charactersEmbedded: 0,
    };
  };
  /** Whether the plan gives a column a working column for the target model. */
  const hasNext = (entry: VectorColumnPlanEntry): boolean =>
    entries.get(key(entry.stream, nextColumnName(entry.column)))?.role === 'next';

  /** The error that stops a full refresh before the table changes. */
  const stopFullRefresh = (
    entry: VectorColumnPlanEntry,
    state: VectorColumnState,
    why: string
  ): CommandError =>
    new CommandError(
      `Vector column "${entry.column}" of table "${entry.table}" can't take vectors of ` +
        `model "${state.model}" in this full refresh: ${why}. A full refresh replaces every ` +
        'row, so the run stopped before it changed anything: nothing in table ' +
        `"${entry.table}" changed.`,
      1
    );
  /** The stop for a column whose model the host refuses or gives another length. */
  const refusal = (entry: VectorColumnPlanEntry, state: VectorColumnState) => {
    if (state.nullReason === 'model_unavailable') {
      return stopFullRefresh(entry, state, 'the host could not embed with that model');
    }
    if (state.nullReason === 'dimensions_mismatch') {
      return stopFullRefresh(
        entry,
        state,
        `the host's model has another length than the ${state.dimensions} dimensions the instruction names`
      );
    }
    return undefined;
  };

  const states = new Map<string, VectorColumnState>();
  /**
   * How a column embeds in each mode but `fill`, which `states` holds at first. A moving
   * column's are built up front; another column's full-refresh state is built only once its
   * stream's SCHEMA says the load is a full refresh, so a run that is no full refresh asks the
   * host for nothing new.
   */
  const alternatives = new Map<string, Partial<Record<VectorMoveMode, VectorColumnState>>>();
  for (const [entryKey, entry] of entries) {
    const moving = entry.role !== 'next' && hasNext(entry);
    states.set(entryKey, await stateFor(entry, moving));
    if (!entry.move) continue;
    alternatives.set(entryKey, {
      full_refresh: await stateFor(vectorMoveEntry(entry, 'full_refresh')),
      ...(moving ? { blocked: await stateFor(entry) } : {}),
    });
  }
  /** How each moving column loads (`vectorMoveLoadShape`), once its stream's SCHEMA arrived. */
  const shapes = new Map<string, string>();
  /** Full-refresh columns whose model was checked, and the models a test text proved. */
  const proved = new Set<string>();
  const provedModels = new Set<string>();

  // Only the models of columns that take vectors set the batch size. Each column cuts its own
  // texts to its own model's limit. The size follows the models the run uses now, because a full
  // refresh connects the models of the columns it rebuilds only when their SCHEMA arrives.
  const textsPerRecord = Math.max(...Object.values(config.streams).map((fields) => fields.length));
  const currentBatchSize = (): number => {
    const usable = [
      ...new Set(
        [
          ...states.values(),
          ...[...alternatives.values()].flatMap((byMode) => Object.values(byMode)),
        ]
          .filter((state) => state.usable)
          .map((state) => connections.get(state.model))
      ),
    ].filter((connection): connection is HostEmbeddingConnection => connection !== undefined);
    return Math.max(0, ...usable.map((c) => c.textsInFlight), textsPerRecord);
  };

  const vectorColumns: VectorColumns = {
    batchSize: currentBatchSize,
    column: (stream, outputName) => {
      const state = states.get(key(stream, outputName));
      return state?.dropped ? undefined : state;
    },
    next: (stream, outputName) => {
      const state = states.get(key(stream, nextColumnName(outputName)));
      return state && state.entry.role === 'next' && !state.dropped ? state : undefined;
    },
    chooseMoves(schema) {
      for (const [entryKey, entry] of entries) {
        // A column that a full refresh keeps as it is has no mode to track.
        if (entry.stream !== schema.stream || (!entry.move && !entry.fullRefresh?.rebuilt)) {
          continue;
        }
        const mode = vectorMoveMode(entry, schema);
        const shape = vectorMoveLoadShape(entry, schema);
        const known = shapes.get(entryKey);
        if (known !== undefined) {
          if (known !== shape) {
            throw new CommandError(
              `Stream "${schema.stream}" changed its load strategy or its key during the run ` +
                `while vector column "${entry.column}" is moving. Nothing more was embedded; ` +
                'run the pipeline again.',
              1
            );
          }
          continue;
        }
        shapes.set(entryKey, shape);
        if (mode === 'fill') continue;
        const alternative = alternatives.get(entryKey)?.[mode];
        if (!alternative && !entry.move) {
          // Only `prepareSchema` proves the model before a full refresh; never go on without it.
          throw new CommandError(
            `Vector column "${entry.column}" of table "${entry.table}" is in a full refresh, but ` +
              "its model wasn't checked first. Nothing was embedded.",
            1
          );
        }
        if (alternative) states.set(entryKey, alternative);
        const next = states.get(key(entry.stream, nextColumnName(entry.column)));
        if (next?.entry.role === 'next') next.dropped = true;
      }
    },
    async prepareSchema(schema) {
      for (const [entryKey, entry] of entries) {
        if (entry.stream !== schema.stream || entry.move || !entry.fullRefresh) continue;
        if (vectorMoveMode(entry, schema) !== 'full_refresh') continue;
        if (!entry.fullRefresh.rebuilt) {
          // A full refresh keeps this column, but empties the table: its model must work.
          const state = states.get(entryKey)!;
          const stopped = refusal(entry, state);
          if (stopped) throw stopped;
          continue;
        }
        if (alternatives.has(entryKey)) continue;
        alternatives.set(entryKey, {
          full_refresh: await stateFor(vectorMoveEntry(entry, 'full_refresh')),
        });
      }
      vectorColumns.chooseMoves(schema);
      for (const [entryKey, entry] of entries) {
        const alternative = alternatives.get(entryKey)?.full_refresh;
        if (
          entry.stream !== schema.stream ||
          !alternative ||
          states.get(entryKey) !== alternative
        ) {
          continue;
        }
        if (proved.has(entryKey)) continue;
        // The load drops a column that the table already has: a rebuild always does, a move
        // only when its plan says so. A new column has nothing to lose.
        const actions = entry.fullRefresh?.move?.actions ?? [];
        if (entry.move && actions.length === 0) {
          // The move drops nothing. It keeps the target's column when that has its label, and the
          // full refresh empties the table around it, so the model must work. Anything else here
          // is a new column, which has nothing to lose.
          const refused =
            alternative.entry.label === 'matched' ? refusal(entry, alternative) : undefined;
          if (refused) throw refused;
          continue;
        }
        // Any dropped column, the working column included, holds vectors that the new ones must
        // replace, so prove the model first.
        const stopped = refusal(entry, alternative);
        if (stopped) throw stopped;
        const stop = (why: string): CommandError => stopFullRefresh(entry, alternative, why);
        if (!provedModels.has(alternative.model)) {
          const connection = connections.get(alternative.model);
          try {
            const result = await connection!.embed([
              truncateToCharacters(PROBE_TEXT, alternative.hostText.maxCharacters ?? Infinity),
            ]);
            const vector = result.vectors[0];
            if (!vector || vector.length !== alternative.dimensions) {
              throw new Error('the host returned no vector of the instructed length');
            }
          } catch (error) {
            throw stop(
              `a test text could not be embedded with it${error instanceof HostEmbeddingError ? ` (${error.code})` : ''}`
            );
          }
          provedModels.add(alternative.model);
        }
        proved.add(entryKey);
      }
    },
    async embed(stream, texts, outputNames) {
      const vectors = new Array<number[] | null>(texts.length).fill(null);
      const rejections = new Map<string, number>();
      let tokensUsed = 0;
      let apiCalls = 0;
      let charactersSent = 0;
      const reject = (code: string, count: number): void => {
        if (count > 0) rejections.set(code, (rejections.get(code) ?? 0) + count);
      };
      const stateAt = (index: number): VectorColumnState => {
        const state = states.get(key(stream, outputNames[index]!));
        if (!state) throw new Error(`No vector column plan for a text of stream "${stream}".`);
        return state;
      };
      // One group per connection: the model a column asks the host for.
      const groups = new Map<string, number[]>();
      for (const index of outputNames.keys()) {
        const model = stateAt(index).model;
        groups.set(model, [...(groups.get(model) ?? []), index]);
      }
      for (const [model, group] of groups) {
        const connection = connections.get(model);
        const indexes = connection ? group.filter((index) => stateAt(index).usable) : [];
        const skipped = group.length - indexes.length;
        if (skipped > 0) {
          for (const index of group) {
            if (!indexes.includes(index)) stateAt(index).rowsWithoutVector += 1;
          }
          reject(MODEL_UNAVAILABLE_REJECTION, skipped);
        }
        if (!connection || indexes.length === 0) continue;
        for (const index of indexes) {
          stateAt(index).charactersEmbedded += texts[index]!.length;
          charactersSent += texts[index]!.length;
        }
        try {
          const result = await connection.embed(indexes.map((index) => texts[index]!));
          tokensUsed += result.tokensUsed;
          apiCalls += result.requests;
          for (const [code, count] of result.rejections) reject(code, count);
          for (const [position, index] of indexes.entries()) {
            const vector = result.vectors[position] ?? null;
            vectors[index] = vector;
            if (vector === null) stateAt(index).rowsRefused += 1;
            else stateAt(index).rowsEmbedded += 1;
          }
        } catch (error) {
          if (!isModelRefusal(error)) throw error;
          refusedModels.add(model);
          provedModels.delete(model);
          // Every request sent counts, the refused one included.
          apiCalls += error instanceof HostEmbeddingError ? (error.requests ?? 1) : 1;
          // The model changed or went away during the run: its rows keep null vectors, also in
          // a moving column's state that a later SCHEMA picks.
          const alternativeStates = [...alternatives.values()].flatMap((byMode) =>
            Object.values(byMode)
          );
          for (const state of [...states.values(), ...alternativeStates]) {
            if (state.model === model && state.usable) {
              state.usable = false;
              state.nullReason = 'model_unavailable';
            }
          }
          for (const index of indexes) stateAt(index).rowsWithoutVector += 1;
          reject(MODEL_UNAVAILABLE_REJECTION, indexes.length);
        }
      }
      return { vectors, tokensUsed, apiCalls, rejections, charactersSent };
    },
    reports() {
      return [...states.values()]
        .filter((state) => !state.dropped)
        .map((state) => {
          const report: VectorColumnReport = {
            stream: state.entry.stream,
            table: state.entry.table,
            column: state.entry.column,
            sourceColumn: state.entry.sourceColumn,
            model: state.model,
            dimensions: state.dimensions,
            label: state.entry.label,
            foundLabel: state.entry.foundLabel,
            requestedModel: state.entry.requestedModel,
            rowsEmbedded: state.rowsEmbedded,
            rowsRefused: state.rowsRefused,
            rowsWithoutVector: state.rowsWithoutVector,
            nullReason: state.nullReason,
            charactersEmbedded: state.charactersEmbedded,
            ...(state.entry.rebuilt ? { rebuilt: state.entry.rebuilt } : {}),
          };
          // A moving column's nulls are planned while its working column takes the vectors.
          const target =
            report.nullReason === 'moving'
              ? states.get(key(state.entry.stream, nextColumnName(state.entry.column)))
              : undefined;
          const targetFailed =
            target !== undefined && (target.nullReason !== null || target.rowsRefused > 0);
          return {
            _v: PROTOCOL_VERSION,
            type: 'LOG',
            level:
              report.nullReason === null || (report.nullReason === 'moving' && !targetFailed)
                ? 'info'
                : 'warn',
            message: describe(report, state.entry, target),
            time: new Date().toISOString(),
            event: VECTOR_COLUMN_EVENT,
            attributes: report as unknown as JsonObject,
          } satisfies LogMessage;
        });
    },
  };

  const first = [...states.values()][0];
  return {
    provider: first?.provider ?? 'host',
    model: first?.model ?? 'host',
    dimensions: first?.dimensions ?? 1,
    batchSize: currentBatchSize(),
    hostText: {},
    embedFn: async () => {
      throw new Error('A run with vector column instructions embeds through its columns.');
    },
    vectorColumns,
  };
}
