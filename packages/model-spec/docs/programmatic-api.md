# Model Spec programmatic API

Most `dogsled model` commands are also library functions. A host application can compile,
run, validate, and test models, and trace their lineage, without starting the CLI. This
page is for developers who embed Dogsled Core in their own application. It lists the
entry points, shows one example of each function, and describes the error contract.

## Import paths

The examples import from the published `@bobsled-inc/dogsled` package. The package
re-exports Model Spec under the `model-spec` subpaths, which map to the workspace
package `@bobsled-inc/model-spec`:

| Published import                          | Workspace import                  |
| ----------------------------------------- | --------------------------------- |
| `@bobsled-inc/dogsled/model-spec`         | `@bobsled-inc/model-spec`         |
| `@bobsled-inc/dogsled/model-spec/project` | `@bobsled-inc/model-spec/project` |

Code in this repository imports the workspace names.

## Entry points

The API has three layers, and a file-less variant for hosts that keep model YAML outside
the file system.

| Layer            | Import                                    | What it provides                                                                                                                                                     |
| ---------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Primitives    | `@bobsled-inc/dogsled/model-spec`         | The compiler: parsers, the dependency graph, code generation, and registries.                                                                                        |
| 2. Loader        | `@bobsled-inc/dogsled/model-spec/project` | `loadProject(cwd)` parses a project on disk into a typed `LoadedProject`.                                                                                            |
| 3. Orchestrators | `@bobsled-inc/dogsled/model-spec/project` | `compileProject`, `runProject`, `validateProject`, `testProject`, `lineageProject`, `expectProject`, `dryRunProject`, `validateSeeds`, `loadSeeds`, and `diffSeeds`. |
| File-less        | `@bobsled-inc/dogsled/model-spec/project` | `compileInMemory` and `dryRunInMemory` work on specs that you pass in, with no files.                                                                                |

The profiler has no library function. Run `dogsled model profile` to profile a table.

## Compile a project on disk

`compileProject` returns the SQL for each model, grouped by integration:

```ts
import { compileProject } from '@bobsled-inc/dogsled/model-spec/project';

const result = await compileProject(process.cwd(), {
  integration: 'duckdb', // Optional. Omit it to compile every integration.
  models: ['fct_orders'], // Optional. The default is all models.
  warnings: true, // Optional. Adds compiler warnings to each result.
});

for (const group of result.byIntegration) {
  console.log(`-- ${group.handle} (${group.dialect})`);
  for (const r of group.results) {
    if (r.ok) console.log(r.sql);
    else console.error(`${r.modelName}: ${r.error}`);
  }
}
```

The result has the following fields:

- `ok`: `false` when any model failed to compile.
- `byIntegration`: one group for each integration, with `handle`, `dialect`,
  `targetSchema`, and a `results` list. A result is `{ ok: true, sql, modelName }` or
  `{ ok: false, error, modelName }`.
- `warnings` and `skipped`: project load warnings, and integrations that no selected
  model uses.
- `metadata`: the metrics, relationships, and verified queries of the project. It's
  present only when you set `includeMetadata: true`.

A fatal project error, such as an unknown reference, throws instead of appearing in
`results`.

## Run models against a warehouse

`runProject` resolves a runner for each integration through `@bobsled-inc/connections`
and executes the models in dependency order:

```ts
import { runProject } from '@bobsled-inc/dogsled/model-spec/project';

const result = await runProject(process.cwd(), {
  models: ['customer_revenue'],
  fullRefresh: false,
});

for (const group of result.byIntegration) {
  const built = (group.executionResults ?? []).filter((r) => r.status === 'success');
  console.log(`${group.handle}: ${built.length} models built`);
}
```

By default, `runProject` reads secrets from `process.env`, and it reads and writes the
run state in `.dogsled/model-spec/run-state.json`. The following options change that:

| Option           | Purpose                                                                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secretResolver` | A `SecretResolver` that supplies values for `${{ env.NAME }}` references. To supply values from memory, pass `new EnvSecretResolver({ NAME: value })` from `@bobsled-inc/dogsled/connections`. |
| `customRunners`  | A `CustomRunnerRegistry` for a dialect and authentication combination that has no built-in runner.                                                                                             |
| `state`          | The prior `RunState`. Dogsled then neither reads nor writes the state file, and it returns the new state in `result.state`.                                                                    |
| `signal`         | An `AbortSignal`. An abort cancels the active statement, starts no later statement, and sets `result.cancelled`.                                                                               |
| `dryRun`         | Builds the plan without opening a runner or saving state.                                                                                                                                      |

A model that fails doesn't throw. The result has `ok: false`, and the failed model
appears in `byIntegration[].executionResults` with `status: 'failed'`. A model change
that needs your action, such as schema drift or an unsupported materialization change,
also appears there, with `exitCode: 3`. A model that publishes to another warehouse needs
a `crossWarehousePublisher` option, and `runProject` throws before it runs anything when
the option is missing.

## Validate, test, and trace lineage

The three functions have the same `byIntegration` shape:

```ts
import {
  lineageProject,
  testProject,
  validateProject,
} from '@bobsled-inc/dogsled/model-spec/project';

const cwd = process.cwd();

const validation = await validateProject(cwd);
if (!validation.ok) throw new Error('Validation failed');

const tests = await testProject(cwd);
for (const group of tests.byIntegration) {
  for (const t of group.tests) {
    console.log(`-- ${t.modelName}::${t.testName}\n${t.sql}`);
  }
}

const lineage = await lineageProject(cwd);
// Each group has handle, dialect, models, columnLineage, and effectiveTiers.
```

- `validateProject` returns `ok`, the results for each model, and the cross-checked
  metadata. It rejects implicit `raw_sql` fallbacks unless you set `strict: false`.
- `testProject` generates the SQL of each model test and doesn't run it. Send the SQL to
  any runner.
- `lineageProject` returns `models` (`DagNode[]`), `columnLineage`, and `effectiveTiers`
  (a `Map<string, TrustTier>`). For more information, see
  [Trace model lineage](lineage-quickstart.md).

## Run seeds

The seed functions are separate, so a host can choose the runner that each one needs.
`loadSeeds` and `diffSeeds` require a `dialect`:

```ts
import { diffSeeds, loadSeeds, validateSeeds } from '@bobsled-inc/dogsled/model-spec/project';

// Parse the seed specs and check the CSV files.
validateSeeds(cwd);

// Compile the SQL and run it.
await loadSeeds(cwd, { dialect: 'duckdb', runner: runnerModule.run });

// Compare the CSV files with the warehouse.
await diffSeeds(cwd, { dialect: 'duckdb', query: runnerModule.query });
```

`runnerModule` is a runner module, which exports a `run` function and a `query`
function. Without `runner`, `loadSeeds` compiles the SQL and doesn't run it. `diffSeeds`
always needs `query`, because it reads the tables of the warehouse. Both functions throw a
`CommandError` with exit code 2 when you omit `dialect`.

## Compile models without files

For a host that keeps model YAML outside the file system, such as in a database,
`compileInMemory` takes parsed `TransformSpec` objects and a `SourceRegistry`:

```ts
import {
  TransformSpecSchema,
  quoteIdentifier,
  type SourceRegistry,
} from '@bobsled-inc/dogsled/model-spec';
import { compileInMemory } from '@bobsled-inc/dogsled/model-spec/project';

const spec = TransformSpecSchema.parse(yamlParsed);
const sources: SourceRegistry = new Map([
  [
    'raw_orders',
    `${quoteIdentifier('RAW', 'snowflake')}.${quoteIdentifier('RAW_ORDERS', 'snowflake')}`,
  ],
]);

const result = compileInMemory({
  models: [{ name: spec.name, spec }],
  sources,
  dialect: 'snowflake',
  targetSchema: 'ANALYTICS',
});

if (result.ok) console.log(result.results);
```

The result has `ok`, a `results` list of `CompileResult` objects, and the
`modelRegistry` that it used. The function sorts the models by their dependencies,
builds the model registry, and calls `compileAll`, so you don't have to write that loop.
The options `selectOnly`, `strict`, `inlineDeps`, `targetDatabase`, and `entryRegistry`
are also available.

## Primitives

The root entry point also exports the primitives that the orchestrators use: `compileAll`,
`buildModelRegistry`, `buildSourceRegistry`, `parseTransformSpec`,
`parseTransformSpecFromParsed`, `generateSql`, `generateSelectSql`, `generateTestSql`,
`materializeSql`, `executeSqlStatements`, `TransformSpecSchema`, `SourceSpecSchema`,
`SeedSpecSchema`, `ResolutionSpecSchema`, `quoteIdentifier`, `quoteLiteral`, `caseName`,
`resolveDialectProfile`, `supportsDialectCapability`, `loadState`, `saveState`,
`computeChecksum`, `stateKey`, `inferDagIntegrations`, `filterDagByIntegration`, and
`filterSourceRegistry`.

A compatibility test in `packages/model-spec/tests/integration/` pins
`buildModelRegistry`, `compileAll`, `quoteIdentifier`, `TransformSpecSchema`, and the
types `CompileResult`, `DagNode`, `MaterializationType`, `SourceRegistry`,
`SupportedDialect`, and `TransformSpec`. Changing them needs a coordinated migration.

## Errors

`loadProject` and `validateProject` turn failures at the project boundary into a typed
`DogsledRuntimeError`, which the project entry point exports. The error has the fields
`kind`, `code`, `operation`, `retryable`, and `cause`. Its `message` is a fixed public
message, so read `cause` for details. A validation failure has `kind: 'validation'`, and
its `cause` is the original `CommandError`, which carries the exit code and the detailed
message. Catch the typed error instead of assuming that every failure is a
`CommandError`:

```ts
import {
  CommandError,
  DogsledRuntimeError,
  loadProject,
} from '@bobsled-inc/dogsled/model-spec/project';

try {
  await loadProject(cwd);
} catch (error) {
  if (error instanceof DogsledRuntimeError) {
    if (error.kind === 'validation' && error.cause instanceof CommandError) {
      console.error(error.cause.message);
    } else {
      throw error;
    }
  } else {
    throw error;
  }
}
```

Compile and validation findings for each integration stay in the result of each
orchestrator. Check `result.ok` for compile, validation, and run results, and inspect
`byIntegration` for test findings.

## What's next

- [Trace model lineage](lineage-quickstart.md): the lineage output and its fields.
- [Programmatic edit API](programmatic-edit-api.md): make targeted edits to model YAML.
- [Library API](../../dogsled/docs/library-api.md): the other entry points of the
  `@bobsled-inc/dogsled` package.
