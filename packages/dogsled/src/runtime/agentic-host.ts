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
  type SupportedDialect,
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
      inputs[ref] = entry.columns.map((column) => ({
        name: column.name,
        type: column.sqlType.toLowerCase() === 'date' ? 'date' : column.type,
        nullable: !column.primary_key,
      }));
    }
  }
  for (const node of project.models) {
    const columns = getModelOutputColumns(node.parsedSpec);
    if (columns.every((column) => column.type)) {
      inputs[node.name] = columns.map((column) => ({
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
    tokensPerAssignment: options.tokensPerAssignment,
    concurrency: options.concurrency ?? 1,
    minDispatchIntervalMs: options.minDispatchIntervalMs ?? 0,
    supportedDialects: ['duckdb', 'postgres', 'snowflake', 'bigquery', 'databricks'],
    incrementalBatches: true,
    incrementalRetryKeys: true,
    // The Postgres driver returns a DATE as a JS Date at local midnight, which turns into the day
    // before east of UTC, so a carried date key would never match its row there.
    incrementalRetryKeyTypes: (handle) =>
      contexts.find((candidate) => candidate.integration.handle === handle)?.dialect === 'postgres'
        ? ['string', 'integer', 'boolean']
        : ['string', 'integer', 'boolean', 'date'],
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
      // In batch mode Dogsled keeps the longest ordered prefix that fits and leaves the
      // rest for the next run, so read in cursor order and one row past the limit.
      const batch = context.incremental?.batch === true;
      const sql = incrementalSelect({
        columns: columns.map((column) => quoteIdentifier(column.name, integration.dialect)),
        from,
        ...(context.incremental ? { cursor: cursor!, after: context.incremental.after } : {}),
        retryKeys: context.incremental?.retry_keys ?? [],
        ordered: batch,
        limit: context.maxRows + 1,
        dialect: integration.dialect,
      });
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
        let bytes = 2;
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
          const parsed = schema.parse(normalized);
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

/** A key value as a literal that compares exactly with the stored value. */
export function retryKeyLiteral(
  value: string | number | boolean,
  dialect: SupportedDialect
): string {
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') return quoteLiteral(value, dialect);
  // Customer key values reach this path, so backslashes are escaped explicitly rather than
  // relying on a session setting. Databricks escapes a quote with a backslash.
  if (dialect === 'postgres') return `E'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  if (dialect === 'databricks') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  return quoteLiteral(value, dialect);
}

/** `(k1 = v1 AND k2 = v2) OR ...` for the keys an earlier run left to retry. */
export function retryKeyPredicate(
  retryKeys: readonly Record<string, string | number | boolean>[],
  dialect: SupportedDialect
): string {
  return retryKeys
    .map(
      (key) =>
        `(${Object.entries(key)
          .map(
            ([name, value]) =>
              `${quoteIdentifier(name, dialect)} = ${retryKeyLiteral(value, dialect)}`
          )
          .join(' AND ')})`
    )
    .join(' OR ');
}

/**
 * The input query. Past a cursor it reads `cursor > after`; with keys to retry it adds, as a
 * separate branch of a UNION ALL, the rows of those keys at or before the cursor. Each branch
 * keeps its own filter, so the cursor still prunes partitions and uses indexes, and each row
 * comes back once.
 */
export function incrementalSelect(options: {
  columns: string[];
  from: string;
  cursor?: string;
  after?: string | number | undefined;
  retryKeys: readonly Record<string, string | number | boolean>[];
  ordered: boolean;
  limit: number;
  dialect: SupportedDialect;
}): string {
  const { columns, from, cursor, after, retryKeys, ordered, limit, dialect } = options;
  const list = columns.join(', ');
  const order = ordered && cursor ? ` ORDER BY ${cursor}` : '';
  if (cursor === undefined || after === undefined) {
    return `SELECT ${list} FROM ${from}${order} LIMIT ${limit}`;
  }
  const past = `${cursor} > ${quoteLiteral(after, dialect)}`;
  if (!retryKeys.length) return `SELECT ${list} FROM ${from} WHERE ${past}${order} LIMIT ${limit}`;
  const carried = `${cursor} <= ${quoteLiteral(after, dialect)} AND (${retryKeyPredicate(retryKeys, dialect)})`;
  return `SELECT ${list} FROM (SELECT ${list} FROM ${from} WHERE ${past} UNION ALL SELECT ${list} FROM ${from} WHERE ${carried}) AS ${quoteIdentifier('agent_retry', dialect)}${order} LIMIT ${limit}`;
}
