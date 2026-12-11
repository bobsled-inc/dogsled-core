import {
  type ResolveRunnerOptions,
  interpolateSecrets,
  withDeclaredSecretNames,
  resolveRunner,
  throwIfCancelled,
} from '@bobsled-inc/connections';
import {
  bucketColumnType,
  quoteIdentifier,
  quoteLiteral,
  resolveRef,
} from '@bobsled-inc/model-spec';
import {
  AgenticColumnsSchema,
  withHostModelDeclarations,
  createAgenticRowSchema,
  getModelOutputColumns,
  type AgenticHost,
  type ExecuteAgent,
} from '@bobsled-inc/model-spec/agentic';
import {
  buildSecretResolver,
  loadProject,
  selectIntegrationContexts,
} from '@bobsled-inc/model-spec/project';
import { CommandError } from '@bobsled-inc/protocol';
import type { ZodIssue } from 'zod';
import { knownModelCostUsd } from '@bobsled-inc/ai';
import { normalizeAgenticInputValue } from './agentic-input.js';
export { normalizeAgenticInputValue } from './agentic-input.js';
import { createAgenticSources, type AgenticResourceSpecLoader } from './agentic-sources.js';

export interface AgenticHostOptions {
  project: Awaited<ReturnType<typeof loadProject>>;
  executeAgent: ExecuteAgent;
  platform: AgenticHost['platform'];
  secretResolver: Awaited<ReturnType<typeof buildSecretResolver>>;
  declaredSecretNames?: readonly string[];
  /**
   * Set to `true` only when `executeAgent` runs every model profile and signs in
   * to the model provider itself, so no profile `api_key` is read. Each
   * profile's own `api_key` name then counts as declared. Source and
   * integration credentials still need declarations. Defaults to `false`.
   */
  hostManagedModelAuth?: boolean;
  /** Enable classification with Nova Micro when the host executor supports it. */
  allowNovaMicroClassification?: boolean;
  /** Exact gateway classifier models supported by the host executor. */
  additionalClassificationModels?: readonly string[];
  runnerOptions?: ResolveRunnerOptions;
  integrationSpecLoader?: AgenticResourceSpecLoader;
  tokensPerAssignment?: number;
  supportedTools?: readonly string[];
  concurrency?: number;
  minDispatchIntervalMs?: number;
  allowBillableSources?: string[];
  /** Overrides the built-in price table used for spend tracking and cost caps. */
  priceUsage?: AgenticHost['priceUsage'];
}

/** Built-in prices from @bobsled-inc/ai. Unknown models return null, never $0. */
export const defaultAgenticPriceUsage: NonNullable<AgenticHost['priceUsage']> = (profile, usage) =>
  knownModelCostUsd(profile.connection as Parameters<typeof knownModelCostUsd>[0], {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
  });

/**
 * A declared vector column: VECTOR, pgvector's halfvec and sparsevec, any case, optionally
 * schema-qualified or quoted. Unquoted names follow PostgreSQL's identifier rule: a letter or
 * underscore first, then letters, digits, underscores or dollar signs, and any non-ASCII
 * character counts as an identifier character.
 */
function isVectorType(type: string): boolean {
  return /^(?:(?:"(?:[^"]|"")+"|[A-Za-z_\P{ASCII}][\w$\P{ASCII}]*)\s*\.\s*)*(?:"(?:vector|halfvec|sparsevec)"|(?:vector|halfvec|sparsevec))(?![\w$\P{ASCII}])(?!\s*\.)/iu.test(
    type.trim()
  );
}

/**
 * Describe row schema failures without any row data. Only issue codes, schema type names, the
 * first path segment when it is a declared column, and the type name of a value are used;
 * Zod's own messages, deeper path segments and unexpected key names are never included.
 */
function describeRowIssues(
  error: { issues: readonly ZodIssue[] },
  columnNames: ReadonlySet<string>,
  row: Record<string, unknown>
): string {
  const typeName = (value: unknown) =>
    value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const lines = error.issues.slice(0, 5).map((issue) => {
    const head = issue.path[0];
    const column = typeof head === 'string' && columnNames.has(head) ? head : undefined;
    const subject = column === undefined ? 'a value' : JSON.stringify(column);
    const nested = issue.path.length > 1 ? ' (nested value)' : '';
    switch (issue.code) {
      case 'invalid_type':
        return `${subject}${nested} expected ${issue.expected}${
          column && issue.path.length === 1 ? `, got ${typeName(row[column])}` : ''
        }`;
      case 'invalid_format':
        return `${subject}${nested} is not a valid ${issue.format}`;
      case 'too_big':
      case 'too_small':
        return `${subject}${nested} is ${issue.code === 'too_big' ? 'above' : 'below'} the allowed ${issue.origin} range`;
      case 'unrecognized_keys':
        return `${subject}${nested} has fields that are not declared`;
      case 'custom':
        return `${subject}${nested} is not bounded JSON data`;
      default:
        return `${subject}${nested} is not valid (${issue.code})`;
    }
  });
  const more = error.issues.length > 5 ? `; and ${error.issues.length - 5} more` : '';
  return `${lines.join('; ')}${more}`;
}

function formatBytes(bytes: number): string {
  return bytes >= 1048576 ? `${Math.floor(bytes / 1048576)} MiB` : `${bytes} bytes`;
}

export function createAgenticHost(options: AgenticHostOptions): AgenticHost {
  const { project, executeAgent } = options;
  const secretResolver =
    options.declaredSecretNames === undefined
      ? options.secretResolver
      : withDeclaredSecretNames(options.secretResolver, options.declaredSecretNames);
  const tokenProvider = options.runnerOptions?.tokenProvider;
  const contexts = selectIntegrationContexts(project);
  const inputs: Record<string, unknown> = Object.create(null);
  for (const [ref, entry] of project.sourceEntries) {
    if ('columns' in entry && entry.columns?.length) {
      // Embedding vectors are not useful to a model and cost tokens, so AI steps never read them.
      const readable = entry.columns.filter((column) => !isVectorType(column.sqlType));
      if (readable.length === 0) continue;
      inputs[ref] = readable.map((column) => ({
        name: column.name,
        type: column.sqlType.toLowerCase() === 'date' ? 'date' : column.type,
        nullable: !column.primary_key,
      }));
    }
  }
  for (const node of project.models) {
    const columns = getModelOutputColumns(node.parsedSpec);
    if (columns.every((column) => column.type)) {
      const readable = columns.filter((column) => !isVectorType(column.type!));
      if (readable.length === 0) continue;
      inputs[node.name] = readable.map((column) => ({
        name: column.name,
        type: column.type!.toLowerCase() === 'date' ? 'date' : bucketColumnType(column.type!),
        nullable:
          'nullable' in column
            ? column.nullable
            : !('not_null' in column && column.not_null) &&
              !('primary_key' in column && column.primary_key),
      }));
    }
  }
  return {
    executeAgent,
    priceUsage: options.priceUsage ?? defaultAgenticPriceUsage,
    supportedTools: options.supportedTools,
    sources: createAgenticSources({
      project,
      inputs,
      contexts,
      secretResolver,
      allowBillableSources: options.allowBillableSources,
      tokenProvider,
      runnerOptions: options.runnerOptions,
      integrationSpecLoader: options.integrationSpecLoader,
    }),
    inputs,
    platform: withHostModelDeclarations(options.platform, secretResolver.declaredSecretNames),
    ...(options.hostManagedModelAuth === true ? { hostManagedModelAuth: true } : {}),
    ...(options.allowNovaMicroClassification === true
      ? { allowNovaMicroClassification: true }
      : {}),
    ...(options.additionalClassificationModels?.length
      ? { additionalClassificationModels: [...options.additionalClassificationModels] }
      : {}),
    tokensPerAssignment: options.tokensPerAssignment,
    concurrency: options.concurrency ?? 1,
    minDispatchIntervalMs: options.minDispatchIntervalMs ?? 0,
    supportedDialects: ['duckdb', 'postgres', 'snowflake', 'bigquery', 'databricks'],
    incrementalBatches: true,
    async prepare(context) {
      throwIfCancelled(context.signal);
      const integration = contexts.find(
        (candidate) => candidate.integration.handle === context.integration
      );
      if (!integration) throw new CommandError('Agentic input integration was not found', 2);
      const columns = AgenticColumnsSchema.parse(
        context.inputColumns ?? context.resolved.steps[0]!.input_columns
      );
      const relation = resolveRef(context.inputRef, integration.registry, integration.modelReg);
      if (!relation.ok) throw new CommandError(relation.error, 2);
      const from = context.inputSql
        ? `(${context.inputSql}) AS ${quoteIdentifier('agent_input', integration.dialect)}`
        : relation.fqTableName;
      const cursor = context.incremental
        ? quoteIdentifier(context.incremental.cursor_field, integration.dialect)
        : undefined;
      const filter =
        context.incremental?.after === undefined
          ? ''
          : ` WHERE ${cursor} > ${quoteLiteral(context.incremental.after, integration.dialect)}`;
      // In batch mode Dogsled keeps the longest ordered prefix that fits and leaves the
      // rest for the next run, so read in cursor order and one row past the limit.
      const batch = context.incremental?.batch === true;
      const order = batch ? ` ORDER BY ${cursor}` : '';
      const sql = `SELECT ${columns.map((column) => quoteIdentifier(column.name, integration.dialect)).join(', ')} FROM ${from}${filter}${order} LIMIT ${context.maxRows + 1}`;
      const connection = await interpolateSecrets(
        integration.integration.integration,
        secretResolver
      );
      const runner = await resolveRunner(connection, {
        ...options.runnerOptions,
        secretResolver,
        tokenProvider,
      });
      try {
        throwIfCancelled(context.signal);
        if (!runner.query) throw new CommandError('Agentic input runner must support queries', 2);
        const rows = await runner.query(sql, undefined, { signal: context.signal });
        throwIfCancelled(context.signal);
        if (rows.length > context.maxRows && !batch) {
          throw new CommandError(
            `Agentic input "${context.inputRef}" has more than ${context.maxRows} rows; use an incremental source to process it in batches`,
            2
          );
        }
        const schema = createAgenticRowSchema(columns);
        const columnNames = new Set(columns.map((column) => column.name));
        let bytes = 2;
        let rowNumber = 0;
        const normalizedRows: unknown[] = [];
        for (const row of rows) {
          const normalized: Record<string, unknown> = Object.create(null);
          for (const column of columns) {
            const actual = Object.keys(row).find(
              (name) => name.toLowerCase() === column.name.toLowerCase()
            );
            const value = actual === undefined ? undefined : row[actual];
            if (typeof value === 'string' && Buffer.byteLength(value) > context.maxBytes) {
              throw new CommandError(
                `A value in column "${column.name}" of agentic input "${context.inputRef}" is larger than the ${formatBytes(context.maxBytes)} batch limit`,
                2
              );
            }
            normalized[column.name] = normalizeAgenticInputValue(value, column.type);
          }
          rowNumber += 1;
          const checked = schema.safeParse(normalized);
          if (!checked.success) {
            // Built from issue codes and column names only, so no row data is exposed.
            throw new CommandError(
              `Agentic input "${context.inputRef}" row ${rowNumber} of this read does not match its declared column types: ${describeRowIssues(checked.error, columnNames, normalized)}`,
              2
            );
          }
          const parsed = checked.data;
          bytes += Buffer.byteLength(JSON.stringify(parsed)) + 1;
          normalizedRows.push(parsed);
          // In batch mode one row past the byte limit tells Dogsled more rows remain.
          if (bytes > context.maxBytes) {
            if (batch) break;
            throw new CommandError(
              `Agentic input "${context.inputRef}" is larger than ${formatBytes(context.maxBytes)}; use an incremental source to process it in batches`,
              2
            );
          }
        }
        return normalizedRows;
      } finally {
        await runner.close?.();
      }
    },
  };
}
