# Library API

A host application can embed Dogsled Core through the entry points of the
`@bobsled-inc/dogsled` package. This page describes the entry points that run on a
server, the main functions of each, and the limits and guarantees that a host can rely
on. For the command line, see the [documentation home](../../../docs/README.md).

## Entry points

Each entry point is a subpath of the package. The package root exports configuration and
runner metadata only. The execution entry points are separate, so a host that needs only
project metadata doesn't load the runtime.

| Subpath                                   | What it provides                                                                                                       |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `@bobsled-inc/dogsled/project-skills`     | Load and validate Project Skills and the Project guide.                                                                |
| `@bobsled-inc/dogsled/manifest`           | Generate and parse the pipeline manifest of a project.                                                                 |
| `@bobsled-inc/dogsled/validation`         | Inject your own integration catalog into project validation.                                                           |
| `@bobsled-inc/dogsled/resources`          | Look up and query Resources during a request.                                                                          |
| `@bobsled-inc/dogsled/actions`            | Run a write Action, with a preview step.                                                                               |
| `@bobsled-inc/dogsled/pipeline`           | Run a named pipeline of a project.                                                                                     |
| `@bobsled-inc/dogsled/agentic`            | Create the host and the Jev executor for agentic models.                                                               |
| `@bobsled-inc/dogsled/source-query`       | Query API-backed sources. See [Source query API](source-query-programmatic-api.md).                                    |
| `@bobsled-inc/dogsled/model-spec/project` | Compile, run, validate, and test models. See [Model Spec programmatic API](../../model-spec/docs/programmatic-api.md). |

## Load Project Skills and the Project guide

The `project-skills` subpath has no native dependencies:

```typescript
import {
  buildProjectSkillsManifest,
  getProjectSkill,
  loadProjectGuide,
  loadProjectSkills,
  validateProjectSkills,
} from '@bobsled-inc/dogsled/project-skills';

const skills = await loadProjectSkills('/srv/project');
const skill = await getProjectSkill('/srv/project', 'project-overview');
const guide = await loadProjectGuide('/srv/project');
await validateProjectSkills('/srv/project');
const snapshot = await buildProjectSkillsManifest('/srv/project');
```

Four of the functions validate the Project guide by default: `loadProjectSkills`,
`getProjectSkill`, `validateProjectSkills`, and `buildProjectSkillsManifest`. Pass
`guide: false` for a call that handles Skills only, or pass `guide: { maxFileBytes }` to
change the read limit. The CLI equivalents are `dogsled skill validate --no-guide` and
`dogsled doctor --no-guide`.

When a Skill declares references, these functions read the model and pipeline names from
the pipeline configuration of the project, and they check the structure of the
references. They don't check credential declarations, so they need no host options and
keep working after a host secret is removed. Project validation still enforces the
declarations. The functions accept the `declaredEnvNames` and `hostManagedModelAuth`
options for compatibility, and the options have no effect.

Project Skills and the Project guide are guidance, not authority. Loading a reference
doesn't grant access to its model, Resource, Action, or pipeline. For the formats, the
manifests, and the adapter workflow, see
[Project guide and skills](../../../docs/guides/project-skills.md).

## Generate a pipeline manifest

The `manifest` subpath compiles a project and validates a saved manifest:

```typescript
import { generateProjectManifest, parsePipelineManifest } from '@bobsled-inc/dogsled/manifest';

const generated = await generateProjectManifest({ projectRoot: '/srv/project' });
const persisted = parsePipelineManifest(JSON.parse(await readManifest()));
```

`generateProjectManifest` finds `dogsled.yml`, runs the same full cross-validation as the
CLI, resolves the extract resources, and returns the `dogsled.pipeline.dag` manifest at
the lowest version that can carry it: version 7, or version 8 when a pipeline sets `pack_size` or `start_after`. The manifest uses the `DOGSLED_PIPELINE_*` command contract and keeps the
`warehouse` IDs of sources and models. An extract pipeline can also carry a managed
`destination_warehouse` ID, which doesn't change the task commands.

Version 8 adds three optional fields to version 7: `pack_size` on an extract pipeline,
`folder` on an entry of its `resource_metadata` (written only in a version 8 manifest),
and `start_after` on a models pipeline.
`parsePipelineManifest` accepts versions 7 and 8, and rejects a version 7 manifest that
carries a version 8 field. It throws a `PipelineManifestValidationError` for any other
version, for a malformed manifest, and for a graph that isn't valid, which includes a
`start_after` that names an unknown pipeline, names the pipeline itself, or closes a cycle. Each issue has a stable code and a path. The function
`safeParsePipelineManifest` returns the issues instead of throwing.

The default validation catalog is generated at build time. It contains no integration
YAML and no imports of the execution packages, so server and serverless bundlers don't
have to trace the private integration package of Dogsled. A host that has its own
integration registry can inject the same narrow interface:

```typescript
import { generateProjectManifest } from '@bobsled-inc/dogsled/manifest';
import { createValidationCatalog, type ValidationCatalog } from '@bobsled-inc/dogsled/validation';

const validationCatalog: ValidationCatalog = createValidationCatalog(hostIntegrationSnapshot);
const generated = await generateProjectManifest({ projectRoot: '/srv/project', validationCatalog });
```

Dogsled reuses the injected catalog for source and resource validation, entity variants,
`for_each` grouping, secret enumeration, and manifest generation. The lower-level
`generateManifest` function keeps its `integrations` option for callers that already
provide resolved pipelines.

## Look up and query Resources

Use the `resources` subpath for small reads during a request on a server host. It
exposes lookup and query operations without adding the Resource runtime to the root
import of Dogsled:

```typescript
import { lookupResource, queryResource } from '@bobsled-inc/dogsled/resources';

const controller = new AbortController();

const users = await lookupResource({
  integration,
  resource: userLookupResource,
  input: { user_id: 'u-123' },
  secrets: requestSecrets,
  signal: controller.signal,
  limits: {
    maxRecords: 1,
    maxResultBytes: 64 * 1024,
    maxNetworkRequests: 2,
  },
});

const search = await queryResource({
  integration: searchIntegration,
  resource: searchResource,
  search: 'recent warehouse security guidance',
  limit: 5,
  secrets: requestSecrets,
  signal: controller.signal,
  authorizeBillable: async ({ billing }) => approveCost(billing),
});
```

Pass validated Integration and Resource specs from the current project. Pass the secrets
for the current request, and don't copy them into a Resource.

- A lookup returns an array of at most one record. Its limits have the following values:
  `maxRecords` is `1`, `maxResultBytes` is at most 262,144 (256 KiB), and
  `maxNetworkRequests` is at most `3`. The defaults are the same as the maximums.
- `queryResource()` accepts either a `filter` or a `search`, but not both. A `limit` can
  be at most 10,000. It can list a Resource that has no `query:` block when you pass no
  filter or search, so use `limit` to bound that list.
- A billable Resource fails before the network call unless `authorizeBillable` returns
  `true`. For a lookup, the approval context includes `maxNetworkRequests`, so the host
  can approve the highest possible request cost.

### Query a Resource with ancestors

A Resource can have canonical `extract.for_each` ancestors. For that case, use the graph
functions instead of reimplementing the bindings in your host. `planQueryFanOut()` is
pure and returns a serializable contract. `queryResourceFanOut()` doesn't write
extraction state. It runs in one of two modes:

- `targeted` makes only the request for the target Resource, when every required target
  input is known.
- `fan_out` queries the declared chain of ancestors first, keeps the bindings correlated,
  and then queries the target for each parent row.

```typescript
import { planQueryFanOut, queryResourceFanOut } from '@bobsled-inc/dogsled/resources';

const plan = planQueryFanOut({ resources: deployedResources, target: 'events' });
const result = await queryResourceFanOut({
  integration,
  resources: deployedResources,
  target: 'events',
  mode: 'fan_out',
  plan,
  // Repeat non-default planning policy here when the plan used it.
  maxDepth: 5,
  maxResources: 20,
  limits: { maxProviderAttempts: 100, maxParentWorkItems: 100 },
  secrets: requestSecrets,
  signal: controller.signal,
});
```

The plan is small and JSON-safe. It contains the following:

- The `target` and the `topologicalOrder` from the root to the target.
- The `nodes`, each with a role, and the parent and child `edges`.
- The exact binding tuples (`field`, `input`, and `source`) and the `for_each.where`
  predicates.
- The effective concurrency.
- The required root inputs. A host must provide them for a fan-out, and Dogsled rejects a
  missing one before it contacts the provider.
- Every contextual ancestor that an `output.from` value references.
- A canonical SHA-256 fingerprint of the Resource definitions of the target chain.

Pass the same Resource specs of the target chain to planning and to execution. Dogsled
rejects a supplied plan that no longer matches them. When you plan with a `maxDepth` or
`maxResources` that isn't the default, pass the same values to execution. The plan
carries the effective concurrency of each edge, and `limits.maxConcurrency` can enforce a
stricter ceiling at execution.

In `targeted` mode, you must supply every required target input and every input that
comes from a parent. Dogsled makes no ancestor request, and it projects only the ancestor
context that the canonical binding tuple proves. It rejects nested or unrelated
`output.from` context before the target request. In `fan_out` mode, Dogsled applies
`for_each.where` before it schedules a child, preserves the order of parents and pages,
and maps only the target rows. Query-time execution never reads or changes extractor
bookmarks, batches, or durable state.

### Limits for a fan-out

`QueryFanOutLimits` has the following defaults and hard ceilings:

| Limit                 | Default   | Ceiling    |
| --------------------- | --------- | ---------- |
| `maxParentWorkItems`  | 100       | 10,000     |
| `maxTargetRows`       | 9,999     | 10,000     |
| `maxProviderAttempts` | 100       | 10,000     |
| `maxMappedBytes`      | 64 MiB    | 256 MiB    |
| `maxConcurrency`      | 4         | 64         |
| `deadlineMs`          | 5 minutes | 30 minutes |

Every HTTP or Model Context Protocol (MCP) page, retry, redirect, and authentication
retry uses the shared provider-attempt budget. The `counts` field of `QueryResourceFanOutResult` reports
`parentWorkItems`, `targetRows`, `providerAttempts`, the aliases `requestCount` and
`resultCount`, `mappedBytes`, the observed `maxConcurrency`, and `durationMs`. These are
execution counters, not extraction state.

A requested `limit` that Dogsled reaches returns `limitReached: true` with the rows so
far. Exhausting any safety limit throws `QueryFanOutError`, and Dogsled never returns
partial rows. A failure of any provider call or child query fails the whole operation.

`QueryFanOutError` preserves the original `cause`. It exposes the following fields:

- A stable `code`, the Dogsled `kind`, and the `phase`.
- The target, current, and parent Resource.
- The complete binding tuple and the safe parent ordinal, when they apply.
- The aggregate counts and `retryable`.
- The provider status, and a bounded, redacted provider message and cause chain.
- A `correlationId` that the host can supply.

## Execute an Action

Use the `actions` subpath for writes during a request:

```typescript
import { executeAction } from '@bobsled-inc/dogsled/actions';

const preview = await executeAction(action, input, {
  dryRun: true,
  resolvedIntegration: integration,
  secrets: requestSecrets,
});

// The host app shows the preview and gets approval before this call.
const receipt = await executeAction(action, input, {
  resolvedIntegration: integration,
  secrets: requestSecrets,
  signal: controller.signal,
  limits: { timeoutMs: 30_000, maxResponseBytes: 256 * 1024 },
  safeErrors: true,
});
```

With `dryRun`, Dogsled builds a safe preview and doesn't send the write. Dogsled doesn't
grant approval itself. Your host must check the project policy and get the approval of the
user before it calls `executeAction` without `dryRun`. The result is a small receipt that
reports success or a stable error code. It doesn't return the full upstream response.

A failed receipt separates the following two causes in `error.code`. Neither is
retryable.

- `auth_error`: the service rejected the credential (HTTP 401).
- `permission_denied`: the service refused the Action (HTTP 403).

When the failure came from an HTTP response, `error.provider_status` holds the status.
For a 4xx response with a JSON body, `error.provider_message` holds the reason that the
provider gives in `error.message`, `message`, a string `error`, `detail`,
`errors[0].message`, or `error_description`, in that order. Dogsled removes control and
formatting characters, sanitizes URLs, and redacts credential-shaped text. It also
redacts the declared credential values and the credentials that it sent with the request,
including minted or refreshed OAuth and custom tokens, authentication header values, and
decoded Basic credentials, in raw, URL-encoded, form-encoded, and JSON-encoded forms. It
limits the message to 300 characters. The message is present with `safeErrors`, which
still replaces `error.message` with stable text. Dogsled never returns the raw body, and
it omits the field for 5xx responses and for bodies without such a string.

## Run a pipeline

Use the `pipeline` subpath to run a named pipeline of a project. It supports
cancellation, bounded previews, incremental state handoff, ordered events, and
structured metrics for each resource:

```typescript
import { runProjectPipeline } from '@bobsled-inc/dogsled/pipeline';

const controller = new AbortController();
const result = await runProjectPipeline({
  projectRoot: '/srv/project',
  pipelineName: 'github',
  resources: ['issues'],
  maxRecords: 100,
  signal: controller.signal,
  state: { streams: {} },
  onEvent: (event) => observe(event),
});
```

For a one-shot Snowflake schema repair, a managed task adapter can add
`reconcileSchema: ['issues']` and `fullRefresh: true` to the invocation. Dogsled resolves
the override against the selected resources and forwards it to the Snowflake loader as
`--reconcile-schema`. The manifest doesn't store the override. The Dogsled MCP server
exposes read-only tools, so an agent that has no shell must reach this API through an
external task adapter that your host runs.

Each entry of `metrics.resources` reports the times of a Resource in milliseconds, the
same times as its stream in the
[`PIPELINE_SUMMARY` message](../../../docs/reference/protocol.md#the-pipeline_summary-message):

- `extractMs`: the time the extractor spent on the Resource, and the embedder's time in a
  pipeline that embeds.
- `outputWaitMs`: present when the extractor waited for the next stage, such as a loader
  that is writing a file, to take its output. `extractMs` leaves this time out.
- `loadMs`: the time the loader spent loading the Resource into a table, or, for a
  `local`, `s3`, or `gcs` destination, converting and writing its files. Files written at
  the same time count once.
- `durationMs`: `extractMs`, `outputWaitMs`, and `loadMs` together. Extraction and loading
  overlap, so it can be longer than the run.

When you supply `state`, Dogsled validates it and uses an isolated backend that stays
inside the project for that invocation. It returns the resulting state and removes the
temporary files after every outcome. A run with `maxRecords` is a preview and doesn't
advance durable state. A failed programmatic fan-out also removes its raw captures, and
Dogsled redacts credential-shaped values from the returned errors, warnings, metrics, and
event callbacks. When the pipeline fails, Dogsled reports a resource that has protocol
metrics but no attributable child error as `unknown`.

Discard the returned `state` when `status` isn't `success`. In a pipeline with one
destination that isn't staged, the extractor saves a Resource's cursor as soon as it sends
the Resource's STATE message, while the loader can still be writing the last files. When
those writes fail, the returned state can be past up to two `buffer_size` buffers of each
stream's records that never reached the destination. Pipelines with several destinations
and staged runs save state only after the load.

## Agentic models in a library host

Use `@bobsled-inc/dogsled/agentic` to create the same input and source host that the CLI
uses. For the CLI setup, the model authoring, and the operations, see the
[user guide](../../../docs/guides/agentic-models.md). For the executor contracts, the
source permissions, the usage accounting, and the verification, see the
[host integration guide](../../model-spec/docs/agentic-hosts.md).

Supply the loaded project, an executor function, the model profiles, and a secret
resolver. You don't need a local executor file.

```typescript
import { createAgenticHost } from '@bobsled-inc/dogsled/agentic';
import { runProject } from '@bobsled-inc/dogsled/model-spec/project';

const host = createAgenticHost({
  project,
  executeAgent,
  platform: { models },
  secretResolver,
  runnerOptions: { customRunners, tokenProvider },
  concurrency: 3,
});

await runProject(project.cwd, {
  project,
  state,
  secretResolver,
  customRunners,
  tokenProvider,
  agentic: { host, run: { id: runId, mode: 'start' } },
});
```

Configure `checkpoint_store` in the `model-spec.yml` of the project when the caller
supplies regular model state. Give both functions the same SQL runner and credential
options: the host reads the inputs and the scoped sources, and `runProject` stores the
checkpoints and publishes the output. The caller owns the executor transport, the model
profile selection, the run identity, and cancellation. Pass the `AbortSignal` of the run
to `runProject`. Dogsled passes assignment signals to the executor and to its source
callbacks.

This entry point doesn't start an LLM provider, a workflow, or a sandbox.

### Use the built-in Jev executor

To use the built-in Jev classification executor, create it with the same resolver:
`executeAgent: createJevExecutor({ secretResolver })`. The `secretResolver` option is
required. Jev never reads a model key from `process.env` by itself, and
`createJevExecutor` throws when you pass no resolver. The resolver decides which key names
are readable. Jev fails closed when the resolver rejects a name or returns an empty value.
For more information, see [Classify rows with Jev](../../model-spec/docs/jev-classification.md).

### Skip model key declarations

When your executor signs in to the model provider itself and never reads the `api_key` of
a profile, pass `hostManagedModelAuth: true` to `createAgenticHost`. Profiles then
validate without declaring their `api_key` names. Pass the same option to the other
entry points that validate or run a project, as the following section lists. Pipeline
embeddings and source credentials still need declarations. With `hostManagedModelAuth`,
always pass an explicit `secretResolver`, and leave the option off if you use the
built-in Jev executor. If Jev runs anyway, it reads the key only through its explicit
`secretResolver` and fails when the key is missing.

### Host declaration options

Every entry point that validates, compiles, or runs the pipeline configuration of a
project accepts the same two options. Both options are names only, and both are off by
default. Dogsled reads no value, and no CLI command sets them. `declaredEnvNames` covers
the `platform.models` profiles and the pipeline embeddings. `hostManagedModelAuth: true`
covers only the own `api_key` name of each profile, so an undeclared embedding key still
fails. The Project Skills functions accept both options for compatibility, and they don't
need them.

| Entry point                                                                                                   | Subpath                      | Where the options go                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `validateProjectPipelines`, `resolveProjectPipelines`, `loadProjectPipelineConfig`, `generateProjectManifest` | `/manifest`                  | The options object.                                                                                                                     |
| `loadDogsledConfig`                                                                                           | package root and `/manifest` | The second argument.                                                                                                                    |
| `parseReverseEtlProject`                                                                                      | `/reverse-etl`               | The third argument (`ReverseEtlHostDeclarations`).                                                                                      |
| `runProjectPipeline`                                                                                          | `/pipeline`                  | The options object, with `env`.                                                                                                         |
| `createAgenticHost`                                                                                           | `/agentic`                   | `hostManagedModelAuth` and `allowNovaMicroClassification` in the host options. Names through `secretResolver` or `declaredSecretNames`. |
| `resolveAgenticModel`                                                                                         | `/model-spec/agentic`        | `declaredSecretNames`, `hostManagedModelAuth`, and `allowNovaMicroClassification` in the context.                                       |

An application that embeds Dogsled and runs its own classifier can set
`allowNovaMicroClassification: true` to use an `ai-gateway` profile with model
`amazon/nova-micro` for classification. In that application's executor, validate assignments with
`agentAssignmentSchemaFor({ allowNovaMicroClassification: true })` and pass the
same option to `parseAgentAssignmentOutcome`. Choose the option from host
configuration. A custom state store receives the option as the second argument
to `acquire` and can use it with `agenticCheckpointSchemasFor` and
`applyAgenticCheckpoint`. A custom store that ignores the option and uses the default
schemas rejects Nova Micro classification checkpoints.

To use other gateway classifiers, pass `additionalClassificationModels` with
the exact model IDs that the host executes. The option applies to
`createAgenticHost`, `resolveAgenticModel`, assignment validation, and custom
state stores. Use the same list throughout a run and when resuming it.

### Use host-supplied embeddings

A pipeline whose `embed` block has `provider: host` embeds with a model that your
application serves. Set the `https` endpoint and a token in `env`:

```typescript
import {
  HOST_EMBEDDING_TOKEN_ENV,
  HOST_EMBEDDING_URL_ENV,
  runProjectPipeline,
} from '@bobsled-inc/dogsled/pipeline';

await runProjectPipeline({
  projectRoot,
  pipelineName: 'handbook',
  env: {
    [HOST_EMBEDDING_URL_ENV]: 'https://host.example.com/embeddings',
    [HOST_EMBEDDING_TOKEN_ENV]: token,
  },
});
```

Of the stages of the pipeline, only the embed stage gets the two values, and only with
`provider: host`. You can't list them in `declaredEnvNames` or `declaredSecretNames`, and
you must keep them out of every `secrets` map. The token must stay valid until the embed
stage ends. For the requests that your endpoint answers, see
[Host-supplied embeddings](../../../docs/reference/host-embeddings.md).

### Load Resources from a host store

For API Resources that your host stores, pass `integrationSpecLoader` to
`createAgenticHost`. It accepts the same arguments as `loadQueryableResourceSpecs` from
`/integrations`. Given an integration name, a Resource name, and options, it returns the
integration and Resource definitions that `queryResource` accepts, including source specs
with named transports. Your host owns the project overrides and any fallback to the
bundled catalog. An undefined result or a loader error stops the read, and Dogsled
doesn't fall back to the bundled catalog after a supplied loader fails. Without a loader,
Dogsled uses the bundled catalog.

Dogsled still resolves secrets through `secretResolver`, and it enforces the assignment
source permissions, the approval of paid sources, cancellation, and the response limits.
Loading the definition of a paid Resource doesn't authorize a paid request. The option
doesn't change the warehouse that reads the model inputs or publishes the output.

### Handle source callback errors

A failure in a source callback keeps the original error in a non-enumerable `cause` for
the trusted diagnostics of your host. The public message stays generic. The cause can
contain private data or credentials, so don't send it to an agent, serialize it into a
response, or log it without removing sensitive details. The assignment source boundary of
Dogsled removes this cause before the error reaches the executor.
