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
  PROTOCOL_VERSION,
  requireHostEmbeddingEnv,
  VECTOR_COLUMN_EVENT,
  type JsonObject,
  type LogMessage,
  type VectorColumnNullReason,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnReport,
} from '@bobsled-inc/protocol';

import type { HostEmbedConfig } from '../config.js';
import type { HostTextRules } from '../runtime/embedding-text.js';
import { outputColumnName } from '../output-column.js';
import type { VectorColumns, VectorColumnState } from '../runtime/vector-columns.js';
import type { EmbedStage } from './host-stage.js';

/** The code that counts a text whose vector is null because its column's model was refused. */
export const MODEL_UNAVAILABLE_REJECTION = 'model_unavailable';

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
    const configured = (
      Object.hasOwn(config.streams, entry.stream) ? config.streams[entry.stream]! : []
    ).some(
      (field) =>
        field.field === entry.sourceColumn &&
        outputColumnName(field.field, field.as) === entry.column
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

function describe(report: VectorColumnReport): string {
  const where = `Vector column "${report.column}" of table "${report.table}"`;
  switch (report.nullReason) {
    case null:
      return (
        `${where} uses model "${report.model}" (label ${report.label}): ` +
        `${report.rowsEmbedded} rows embedded`
      );
    case 'model_mismatch':
      return (
        `${where} is labelled with model "${report.foundLabel?.model}" and ` +
        `${report.foundLabel?.dimensions} dimensions, not "${report.model}" and ` +
        `${report.dimensions}, so ${report.rowsWithoutVector} rows have null vectors`
      );
    case 'label_missing':
      return (
        `${where} has no Dogsled label, so ${report.rowsWithoutVector} rows have null vectors. ` +
        'Adopt it to label it with the instructed model, only if that model made every vector in it'
      );
    case 'foreign_comment':
      return (
        `${where} has a comment that Dogsled didn't write, so ${report.rowsWithoutVector} rows ` +
        'have null vectors. Dogsled never overwrites that comment with a label'
      );
    case 'model_unavailable':
      return (
        `${where} uses model "${report.model}", which the host could not embed with, so ` +
        `${report.rowsWithoutVector} rows have null vectors and no other model was used`
      );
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

  const states = new Map<string, VectorColumnState>();
  for (const [entryKey, entry] of entries) {
    let nullReason = nullReasonOf(entry);
    let provider = 'host';
    let hostText: HostTextRules = {};
    if (labelStateEmbeds(entry.label)) {
      const connection = await connect(entry.model);
      if (!connection) nullReason = 'model_unavailable';
      else if (connection.model.dimensions !== entry.dimensions) nullReason = 'dimensions_mismatch';
      else {
        provider = connection.model.provider;
        hostText = { maxCharacters: connection.limits.maxInputCharacters };
      }
    }
    states.set(entryKey, {
      entry,
      provider,
      model: entry.model,
      dimensions: entry.dimensions,
      hostText,
      usable: nullReason === null,
      nullReason,
      rowsEmbedded: 0,
      rowsRefused: 0,
      rowsWithoutVector: 0,
      charactersEmbedded: 0,
    });
  }

  // Only the models of columns that take vectors set the batch size. Each column cuts its own
  // texts to its own model's limit.
  const usableConnections = [
    ...new Set(
      [...states.values()]
        .filter((state) => state.usable)
        .map((state) => connections.get(state.model))
    ),
  ].filter((connection): connection is HostEmbeddingConnection => connection !== undefined);
  const textsPerRecord = Math.max(...Object.values(config.streams).map((fields) => fields.length));
  const textsInFlight = Math.max(0, ...usableConnections.map((c) => c.textsInFlight));

  const vectorColumns: VectorColumns = {
    column: (stream, outputName) => states.get(key(stream, outputName)),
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
          // Every request sent counts, the refused one included.
          apiCalls += error instanceof HostEmbeddingError ? (error.requests ?? 1) : 1;
          // The model changed or went away during the run: its rows keep null vectors.
          for (const state of states.values()) {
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
      return [...states.values()].map((state) => {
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
        };
        return {
          _v: PROTOCOL_VERSION,
          type: 'LOG',
          level: report.nullReason === null ? 'info' : 'warn',
          message: describe(report),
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
    batchSize: Math.max(textsInFlight, textsPerRecord),
    hostText: {},
    embedFn: async () => {
      throw new Error('A run with vector column instructions embeds through its columns.');
    },
    vectorColumns,
  };
}
