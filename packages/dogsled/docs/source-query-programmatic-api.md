# Source query API

The source query engine that powers the `dogsled source-query` command is also a
library, in the subpath `@bobsled-inc/dogsled/source-query`. A host application can drive
the engine directly. It can inject the source definitions, the default destination, a
warehouse SQL runner, and the API secrets from memory, so it needs no `sources/` folder
and no `.dogsled/config.yml` file on disk.

Every injection point is optional. When you omit one, the engine behaves as the CLI does:
it loads the `type: source` files from `projectRoot`, wherever they are in the project,
reads the default destination from `.dogsled/config.yml`, and resolves API secrets from
`process.env`.

## Exports

The subpath exports the following functions and classes. It also exports the types of
their arguments and results, such as `RunQueryArgs`, `RunQueryResult`,
`LazyQueryEngineDeps`, `ApiResourceEntry`, `ResolvedDestination`, and
`DeployedModelExecutionPlan`.

| Export                                                            | Purpose                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| `LazyQueryEngine`, `runQueryCommand`                              | Run a query over `sources.NAME` tables.                            |
| `loadApiResourceEntries`                                          | Load the API source entries of a project.                          |
| `sourceNameOf`, `sourceReferenceOf`                               | Read the name or the full reference of a source entry.             |
| `resolveDestinationFor`, `createSqlRunnerFor`                     | Resolve the destination of a source, and open a SQL runner for it. |
| `resolveSourceMaterializerFlags`                                  | Resolve the feature flags of the source materializer.              |
| `referencedSources`, `maxSqlLimitLiteral`, `isMissingTableError`  | Inspect a query, and classify a missing table error.               |
| `resolveModelReferences`, `detectModelReferences`                 | Let a query read derived models by name.                           |
| `stageWarehouseSourceIntoDuckDb`, `createRunnerDuckDbDestination` | Copy a warehouse table into a DuckDB or DuckLake engine.           |
| `materializeWarehouseLeaf`, `DEFAULT_WAREHOUSE_LEAF_ROW_CEILING`  | Copy a warehouse table with a read mode and a row ceiling.         |
| `analyzeDeployedModelProject`, `planDeployedModelExecution`       | Plan the execution of definitions that you keep outside a project. |

## Run a query

The following example runs a query with an in-memory configuration:

```ts
import {
  LazyQueryEngine,
  createSqlRunnerFor,
  type ApiResourceEntry,
} from '@bobsled-inc/dogsled/source-query';

// 1. Provide source definitions in memory (no sources/*.yml needed).
//    Build these from your own config, or load them with
//    loadApiResourceEntries(projectRoot) and filter the result.
const apiResourceEntries: ApiResourceEntry[] = [/* ...resolved api_resource source entries... */];

const engine = new LazyQueryEngine({
  projectRoot: '/tmp/ephemeral-project', // resolves relative paths, such as a relative dbPath
  apiResourceEntries,

  // 2. Inject the default destination instead of reading .dogsled/config.yml.
  //    `dest` selects the kind; remaining fields mirror default_destination.
  defaultDestination: {
    dest: 'duckdb',
    dbPath: '/tmp/cache.duckdb',
    targetSchema: 'analytics',
  },

  // 3. Optionally supply your own warehouse SQL runner. When provided it is used
  //    alongside defaultDestination, which still supplies the dest kind + schema.
  //    Credentials in defaultDestination may be omitted when a runner is injected.
  createSqlRunnerImpl: async ({ destination }) => createSqlRunnerFor({ destination }),

  // 4. Pass resolved API secrets without mutating process.env. These flow through
  //    to the extractor transport auth resolution.
  secrets: {
    GH_TOKEN: process.env.MY_RESOLVED_GITHUB_TOKEN,
  },
});

const result = await engine.runQuery('SELECT id FROM sources.issues LIMIT 100');
console.log(result.rows);
for (const receipt of result.receipts) console.log(receipt);
```

`LazyQueryEngineDeps` is `Omit<RunQueryArgs, 'sql'>`. The `LazyQueryEngine` constructor
takes those dependencies, and `runQuery(sql, opts?)` merges per-call overrides on top of
them. `RunQueryResult` has `rows`, the `receipts` of the sources, and `totalMs`.

To skip the class, pass the same options to the function `runQueryCommand`:

```ts
const result = await runQueryCommand({
  projectRoot,
  sql: 'SELECT id FROM sources.issues',
  apiResourceEntries,
  defaultDestination: { dest: 'duckdb', dbPath, targetSchema: 'analytics' },
  secrets,
});
```

A query must follow these rules:

- Reference sources through the reserved `sources.NAME` namespace. The engine rewrites
  those references to the resolved physical tables.
- Reference at least one `sources.NAME` table. A query without one fails with exit
  code 2.
- Don't use a top-level `LIMIT` greater than 10,000, and don't use `LIMIT ALL`. The
  engine rejects both, with exit code 2.

## Choose a destination

The destination depends on the mode of the sources that the query references:

- **Pure-live queries run in an in-memory DuckDB database.** When every referenced source
  has `mode: live`, the engine loads each API result into a throwaway in-memory DuckDB
  database and runs the SQL there. Nothing persists, and no warehouse is required, so you
  can omit `defaultDestination`. This is the cheapest path for ad-hoc reads and isolated
  tests.
- **Mixed-live queries use scratch tables in a warehouse.** When a query joins live
  sources with persisted sources (`mode: lazy` or `mode: extract`), the persisted
  snapshots stay in their configured warehouse. The engine stages the live API results
  into short-lived scratch tables in that warehouse, so the final join runs on one
  engine, and it cleans them up after the query. Supply a real `defaultDestination`, and
  optionally a `createSqlRunnerImpl`.

The `dest` field of `defaultDestination` selects the kind of destination. When neither
`defaultDestination` nor `.dogsled/config.yml` sets `dest`, the engine uses `ducklake`.

| `dest`      | Required fields                                                                 |
| ----------- | ------------------------------------------------------------------------------- |
| `duckdb`    | `dbPath`. Optional: `targetSchema` (default `sources`).                         |
| `ducklake`  | None. The default catalog is `.dogsled/lake/catalog.ducklake` in `projectRoot`. |
| `bigquery`  | `datasetId` or `dataset`.                                                       |
| `snowflake` | `account`, `username`, `database`, `warehouse`, and `targetSchema` or `schema`. |

## Query derived models

`runQueryCommand` resolves only `sources.NAME` references. To let a query read a derived
Model Spec model by name, as in `SELECT ... FROM MODEL_NAME`, run
`resolveModelReferences` first. It's a pure SQL front end. It compiles each model that the
query references to a self-contained SELECT over `sources.NAME`, with the upstream models
folded into CTEs through `inlineDeps`, and it adds that SELECT as a leading CTE. Pass the
result to `runQueryCommand` unchanged. A query that references no models comes back
byte-identical. `detectModelReferences` returns the model names that a query references,
without rewriting it. The following example resolves the references and runs the query:

```ts
const resolvedSql = await resolveModelReferences(sql, projectRoot);
const result = await runQueryCommand({ sql: resolvedSql, projectRoot, apiResourceEntries });
```

A host whose models don't live on disk can inject the project through
`ResolveModelReferencesOptions`: `project`, `loadProjectImpl`, and `compileProjectImpl`.
Resolution only reads. It persists nothing, and a model that has a live root recomputes
from a fresh fetch on each query.

## Stage a warehouse table

`resolveModelReferences` resolves the references of a derived model to `sources.NAME`,
but it doesn't move any data. It assumes that each `sources.NAME` table already exists in
the engine. A mixed model can join live or lazy API sources with a `warehouse_table`
source from a different warehouse. For such a model, your host must first copy the
warehouse table into the engine, so that the join resolves locally.

`stageWarehouseSourceIntoDuckDb` is that copy step. It reads a `warehouse_table` source
through a runner that you provide, writes it as `sources.NAME` in a DuckDB or DuckLake
engine, and returns `{ sourceName, rowsAffected }`. Your host supplies the runner, which
is its own credentialed connection to the source warehouse and must support `query()`.
Dogsled reads no integration files and no credentials from disk.

```ts
import {
  stageWarehouseSourceIntoDuckDb,
  createRunnerDuckDbDestination,
  createSqlRunnerFor,
  resolveDestinationFor,
  resolveModelReferences,
} from '@bobsled-inc/dogsled/source-query';

// 1. A DatabaseDestination over the engine (a DuckDB file, or a DuckLake catalog).
const engineRunner = await createSqlRunnerFor({
  destination: await resolveDestinationFor({ entry: someLiveLeaf, projectRoot }),
});
const database = createRunnerDuckDbDestination(engineRunner);

// 2. Copy the foreign warehouse table in as `sources.accounts` using the host's
//    own runner for that warehouse (e.g. a Snowflake/BigQuery connection).
await stageWarehouseSourceIntoDuckDb({
  entry: accountsWarehouseEntry, // a warehouse_table SourceRegistryEntry
  sourceName: 'accounts',
  schema: 'sources',
  database,
  sourceRunner: hostWarehouseRunner,
  dialect: 'snowflake',
  tempDir,
});

// 3. Point the model's source ref at the staged table, then fold + run as usual.
//    Rewrite the warehouse leaf's fqRef to `sources.accounts` in the project you
//    pass to resolveModelReferences (the engine's source registry), so the model
//    compiles `FROM sources.accounts`.
const sql = await resolveModelReferences(querySql, projectRoot, { project });
```

The function carries `BIGINT` values as strings through the JSON Lines step and casts them
back to the declared column type on load, so it keeps their precision. It matches the
columns of the source without regard to case, because warehouses such as Snowflake return
upper-case keys. The `dogsled model run` command uses the same function internally for
live mixed views. Exposing it lets your host stage warehouse tables into its own engine
and keep its existing query-time resolution.

## Choose a read mode for a warehouse table

`stageWarehouseSourceIntoDuckDb` copies the whole table on every call. That is wasteful
for a table that rarely changes, and unsafe for a large table, when a mixed model reads
the same warehouse table on every query. `materializeWarehouseLeaf` wraps it with the
same freshness engine that an `api_resource` source uses. A warehouse table gets two read
modes for each reference:

- `live` reads the warehouse table again on every call. It never caches.
- `lazy` stages the table once, reuses the staged snapshot within `maxAge`, and stages it
  again when the snapshot is older. Dogsled keys the snapshot by `sourceName` and
  `currentFilterHash` in the `_dogsled_source_metadata` table of the engine, which lazy
  API sources already use. A host that runs lazy API sources on its DuckLake catalog
  reuses that table as is. Without `maxAge`, a `lazy` table is reused indefinitely after
  it is staged.

The read mode is an argument of the call, not a field of the `warehouse_table` source
entry. One mixed model can read the same warehouse model as `live`, and another can read
it as `lazy`. `lazy` staleness depends on time only. A `lazy` table can serve a snapshot
up to `maxAge` old, and it doesn't follow the re-materialization schedule of the
warehouse model.

```ts
import {
  materializeWarehouseLeaf,
  createRunnerDuckDbDestination,
  DEFAULT_WAREHOUSE_LEAF_ROW_CEILING,
} from '@bobsled-inc/dogsled/source-query';

const database = createRunnerDuckDbDestination(engineRunner); // DuckDB or DuckLake
const receipt = await materializeWarehouseLeaf({
  entry: accountsWarehouseEntry, // a warehouse_table SourceRegistryEntry
  sourceName: 'accounts',
  schema: 'sources',
  database,
  engineRunner, // drives the freshness metadata store + table-existence probe
  sourceRunner: hostWarehouseRunner, // host's own credentialed source connection
  dialect: 'snowflake',
  tempDir,
  mode: 'lazy',
  maxAge: '15m',
  currentFilterHash: 'accounts', // any stable string for this read; it is part of the cache key
  nowIso: new Date().toISOString(),
  maxRows: DEFAULT_WAREHOUSE_LEAF_ROW_CEILING, // OOM safety floor
});
// receipt.action is 'reused' on a cache hit, 'materialized'/'live' on a (re)stage.
```

`maxRows` is the safety limit against running out of memory. The function buffers the
whole table in memory for the JSON Lines step, so an unbounded warehouse table can exhaust
the memory of your host, such as a small container. When you set `maxRows`, the read is
bounded to `maxRows + 1` rows, and the stage fails with a `CommandError` before it
writes any rows if the table has more than `maxRows`. `DEFAULT_WAREHOUSE_LEAF_ROW_CEILING`
is 1,000,000. If your host has little memory, pass your own, lower ceiling.

A `live` table always reads the whole table, up to the `maxRows` ceiling.

## Plan deployed definitions without a project directory

A host can store committed Dogsled definitions in a database. It passes the parsed source
and model objects to Dogsled directly, and it needs no temporary project directory.

`analyzeDeployedModelProject` validates all the definitions. For every derived model, it
returns the following:

- `executionMode`: `materialized` or `on_read`.
- `mixed`: whether the model mixes live and materialized roots.
- `closure`: the dependency-first list of models, and the live and materialized source
  leaves.

`planDeployedModelExecution` does the same analysis for one target model, and it also
returns a self-contained DuckDB SELECT and the source bindings. Every source binding has
a request-local table named `sources.__dogsled_source_N`, so two connections can use the
same source name safely. `entry` is the original deployed source that you use to fetch
rows, and `runtimeEntry` is the same source bound to the internal table for the
query-time runner of Dogsled. A model whose closure includes an agentic model can't run
as a query-time DuckDB SELECT. The following example plans a model's execution and stages
each source:

```ts
const plan = planDeployedModelExecution({
  sources: deployedSourceDefinitions,
  models: deployedModelDefinitions,
  model: 'orders_with_usernames',
});

for (const binding of plan.sourceBindings) {
  // Fetch from binding.entry and stage the bounded rows at binding.internalTable.
}

const rows = await duckdb.query(plan.sql);
```

The planner supports DuckDB only. Its SQL is a fixed contract for the DuckDB runner that
runs queries in Dogsled, not portable warehouse SQL, so the planner has no dialect
option. The planner validates the definitions, analyzes the dependencies, assigns safe
table names, and produces SQL. It doesn't fetch data, run SQL, or enforce row, byte, or
time limits. The plan contains definitions and SQL only, and never credentials or
execution controls. Your host supplies and enforces the limits, and it owns the
credentials, the staging, the execution, the cancellation, and the cleanup.

The integration tests show that deployed live and mixed plans can run through the
existing DuckDB functions with limits that the host supplies. They don't make the planner
an execution runner.

## What's next

- [Library API](library-api.md): the other entry points of the `@bobsled-inc/dogsled`
  package.
- [Model Spec programmatic API](../../model-spec/docs/programmatic-api.md): compile and
  run models from code.
