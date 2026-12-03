# Integrate an agentic host

<!-- last-reviewed: 2026-11-30 -->

This guide shows how to embed Dogsled in an application, run an agentic model through a
host, and write an AI executor. It's for application developers and for maintainers of
executors. If you write models, start with
[Agentic models](../../../docs/guides/agentic-models.md).

The host runs trusted code. The model receives only the capabilities that the executor
exposes to it.

## Before you begin

Install the published `@bobsled-inc/dogsled` package in your application. You also need
a Dogsled project that contains an agentic model.

## Public package entry points

The subpaths of `@bobsled-inc/dogsled` expose the host factory, the project runner, and
the contracts without requiring consumers to install private workspace packages:

| Import                                    | Purpose                                                              |
| ----------------------------------------- | -------------------------------------------------------------------- |
| `@bobsled-inc/dogsled/agentic`            | `createAgenticHost`, `createJevExecutor`, host options               |
| `@bobsled-inc/dogsled/model-spec/agentic` | Model/assignment schemas, executor types, state and publication APIs |
| `@bobsled-inc/dogsled/model-spec/project` | `loadProject`, `buildSecretResolver`, `runProject`                   |
| `@bobsled-inc/dogsled/ai`                 | Provider-neutral generation helpers for custom executors             |

Inside this repository, model-spec code uses the owning workspace's public
`@bobsled-inc/model-spec/agentic` entry point. Don't import across package source
directories, and don't add provider SDKs to model-spec.

## Create a host and run a model

The following example runs a project like the
[agentic-pairs example](../../../examples/agentic-pairs/README.md) with a trusted local
executor. The executor module must export `executeAgent`. Use the reference module from
the example as a starting point. The application supplies the model profiles as
configuration:

```typescript
import { createAgenticHost } from '@bobsled-inc/dogsled/agentic';
import {
  buildSecretResolver,
  loadProject,
  runProject,
} from '@bobsled-inc/dogsled/model-spec/project';
import { executeAgent } from './executor.mjs';

const projectDirectory = '/srv/pair-project';
const project = await loadProject(projectDirectory, { skipEntities: true });
const secretResolver = await buildSecretResolver(projectDirectory, undefined);
const controller = new AbortController();
const host = createAgenticHost({
  project,
  executeAgent,
  secretResolver,
  platform: {
    models: {
      review: {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        api_key: '$OPENAI_API_KEY',
      },
    },
  },
  concurrency: 3,
  minDispatchIntervalMs: 200,
});

const result = await runProject(projectDirectory, {
  project,
  models: ['+pair_assessments'],
  integration: 'local',
  secretResolver,
  signal: controller.signal,
  agentic: {
    host,
    run: { id: 'pairs-20260923', mode: 'start' },
  },
});
```

Retain the run ID, and use `mode: 'resume'` to continue the run. Connect application
cancellation to `controller.abort()`. Don't discard the run promise while its executor
or warehouse calls are active.

The factory supplies normalized input schemas, bounded warehouse preparation, and
scoped source callbacks. `runProject` selects and closes the built-in publisher, and the
caller closes a publisher that it supplies. The factory doesn't start a provider
session, create a sandbox, or run a workflow on its own.

If your application supplies regular model `state`, also configure `checkpoint_store`
in `model-spec.yml` or pass `agentic.stateStore`. Save the returned regular state as
usual. Confirmed agentic publication adds a completion entry to `result.state.models`
under `INTEGRATION.MODEL`, which joins the integration handle and the model name, with
the saved table location. Dry runs, failed publication, and experimental probes don't
register completion. Agentic checkpoints and shared input cursors are separate from
regular state.

Pass the same `customRunners` and `tokenProvider` to the factory's `runnerOptions` and
to `runProject`. Input and source reads, checkpoints, and publication must use
compatible connections and credentials.

For custom input preparation, follow these rules:

- Apply `context.incremental.after` before the row limit.
- Honor `maxRows`, `maxBytes`, and `signal`.
- Reject unsupported type conversions, and never truncate an input to fit.
- If the host sets `incrementalBatches: true`, it receives `context.incremental.batch`.
  Return incremental rows ordered by the cursor field, including at least one row past
  the row or byte limit when more rows exist. Dogsled keeps the ordered prefix that
  fits.
- If the host sets `incrementalRetryKeys: true`, it receives `context.incremental.retry_keys`,
  a list of materialization-key values. Return the rows past the cursor and the rows whose
  key columns equal one of those keys, whatever their cursor, in the same order and limits,
  and return each row once, even when a carried key's row is also past the cursor. Query the
  carried keys in a branch of their own, such as a `UNION ALL` of `cursor > after` and
  `cursor <= after AND (keys)`, so that the cursor still prunes partitions and uses indexes.
  Quote the key columns and escape the values for the dialect without relying on session
  settings. Without this flag, an incremental model stops on a row that fails for good, and
  a run whose cursor store holds carried keys stops before any call. The carried branch
  still reads every partition at or before the cursor while the list is non-empty. A host
  whose driver can't match some key types exactly, such as dates that a driver shifts by the
  local time zone, lists the types it can in `incrementalRetryKeyTypes(integration)`; a model
  with another key type then stops on a failed row.

Source adapters show the executor the message of a `CommandError`, so keep those
messages free of credentials and row data.

## Implement an executor

The public `ExecuteAgent` type accepts a request that contains:

- `assignment`: serializable identity, instructions, profile, prepared input, group and
  processed keys, output schema, limits, and allowed capabilities.
- `signal`: cancellation for this attempt.
- `budget.reserve` and `budget.settle`: token accounting around every model call.
- `sources`: a host callback present only for `agent_loop` requests.

Keep callbacks and signals out of stored payloads. `definition_ref` and
`input_snapshot_ref` are opaque host references, not URLs or file paths for an executor
to open. The host owns their resolution and retention.

Use the [direct executor](../../../examples/agentic-pairs/executor.mjs) and the
[loop executor](../../../examples/agentic-pairs/loop-executor.mjs) as working examples.
They use the public AI helper (`@bobsled-inc/dogsled/ai`), turn off hidden provider
retries, and validate the complete result. Their prompt and response size limits are
example-specific controls in addition to the model's limits. The loop uses the
assignment model-call limit when a saved older run supplies one, then the `maxTurns`
factory option, and otherwise stops after 16 turns.

For each provider call, follow these rules:

- Pass the attempt signal, and report usage on success or failure.
- `budget.reserve` and `budget.settle` remain available and are safe to keep calling.
- A direct call makes one model call. A loop must bound its own turns, because new runs
  send no call limits.
- Treat `null` tokens and deadlines as unlimited. Never serialize numeric infinity.
- Don't invent measured zero usage when usage is missing. Report `unknown` with an
  `unavailable` or `interrupted` reason, and Dogsled charges the attempt's input
  estimate.
- Mark provider errors and missing usage as retryable, so one transient failure doesn't
  stop the run.
- `generateStructured` failures carry the provider's HTTP `status` when known. Report
  401 and 403 as kind `auth`, not retryable, with measured zero usage: providers don't
  bill a rejected request, and retrying can't fix a bad key. Report 429 as a retryable
  provider failure with code `rate_limited`.

Return one of the contract's explicit outcomes:

| Status                  | Required behavior                                                  |
| ----------------------- | ------------------------------------------------------------------ |
| `succeeded`             | Return validated rows, possibly empty, and usage                   |
| `insufficient_evidence` | Return a completed domain result with reason, rows, and usage      |
| `failed`                | Return a safe error kind/code/retryability and usage, with no rows |

Bind the outcome to the exact attempt ID. Preserve grouping and replacement keys, output
grain, types, and nullability. Include the three nullable judgment metadata fields and
leave `_dogsled_run_id` to Dogsled. `parseAgentAssignmentOutcome` checks these rules,
but durable acceptance belongs to the coordinator. A result that arrives after
ownership loss or cancellation must not become accepted work.

Use `createAgentAssignmentOutputSchema(assignment).toJSONSchema()` for the executor's
output tool. It returns the complete `{ rows: [...] }` schema. Don't rebuild the
envelope or its row limit in the host. Use `createAgentAssignmentRowSchema(assignment)`
only when a host needs a row schema. Pass the generated JSON Schema to the provider
SDK. Don't let the SDK infer a schema from the Zod input type: the local data guard
accepts unknown input before it checks the row. SDKs that use `io: 'input'` can lose the
row constraints. Keep the Zod schema for local validation of the returned answer.

Both helpers bind group keys to their exact values and list the evidence source names
that final validation accepts: prepared input references, allowed sources and tools, and
valid evidence that prepared input rows carry. Prepared input citations must keep their
supplied retrieval time. A source that the assignment can query live can use a new
retrieval time. Put a cited URL in `reference`, not in `source`.

The envelope permits at most one row when the group fixes the whole output grain. Other
groups permit up to 1,000 rows. Classification requires exactly one row, an allowed
choice, and confidence from zero to one. Other assignments can return an empty `rows`
array. That differs from returning no answer.

These rules survive JSON Schema transport. An agent runtime can report an invalid tool
submission to the model and let it correct the answer before it ends the assignment.
The schema doesn't itself add retries or change execution limits. Always run
`parseAgentAssignmentOutcome` before you accept output. It also checks the attempt
identity, the complete replacement-key set, multi-row grain uniqueness, and total data
bounds. The schema doesn't grant tool access or prove that the evidence supports a
claim.

Dogsled saves accepted output, not the executor's internal conversation. A retry starts
the assignment again. Design external work for replay, and keep writes out of read-only
source callbacks. Don't report partial work as a successful empty result after
cancellation, timeout, malformed output, or a denied capability.

The reference executors use `costBudgetMode: 'observe'`, so profile and daily dollar
budgets don't apply to them. Use `limits.max_cost_usd` for an agentic dollar cap.
`createAgenticHost` prices usage with the built-in price table. To supply your own
prices, pass `priceUsage`. Provider credentials and raw errors must stay out of
prompts, results, and checkpoints. For more information about schemas and wire bounds,
see [Agentic model and executor contracts](agentic-contracts.md).

## Sources, resources, and tools

The source callback accepts an actual source reference, an operation, and bounded JSON
arguments. Dogsled resolves model aliases before dispatch. Only `read` and `search` are
allowed, and capabilities still depend on the underlying source. The built-in adapter
uses declared fields, source request mapping, credentials, and response bounds. Paid
sources need separate `allowBillableSources` approval.

For API resources that your application stores, supply `integrationSpecLoader` to
`createAgenticHost`. It takes the same arguments as `loadQueryableResourceSpecs` from
`@bobsled-inc/dogsled/integrations` and returns integration and resource definitions
that `queryResource` accepts. The host owns overrides and any catalog fallback. A
supplied loader that fails or returns no definition stops the read. Dogsled doesn't
silently fall back to its bundled catalog.

Extra host tools use `supportedTools` and the assignment's `allowed_tools`. When YAML
omits `execution.tools`, agent loops inherit the approved host defaults. An
explicit list restricts that set, and an empty list turns it off. Dogsled validates
names and binds the effective set into checkpoint identity. Your executor must expose
only allowed tools and own their implementation, authorization, credentials,
cancellation, call accounting, and audit records. The factory doesn't dispatch host
tools automatically.

Source and tool data can contain misleading instructions. Keep it in the data channel of
your executor, and don't let it change permissions. Evidence from a host tool must use
its declared name, a returned reference, and the actual retrieval time. Dogsled checks
the shape and the allowed names. If you need proof that a resource was fetched, the host
must verify claims against its observations.

Trusted source adapter errors can retain a non-enumerable `cause` for diagnosis. It
might contain credentials or private data. Don't serialize it for the model, and don't
log it without removing sensitive content. The assignment boundary strips it.

## Persistence and publication

Use the built-in local store for one persistent host, or configure a warehouse
checkpoint store for workers that might restart elsewhere. A supplied store must hold
exclusive ownership through execution and publication, fence obsolete owners, and
atomically apply the exported `applyAgenticCheckpoint` transition. The result of the
transition is deeply frozen, so save it as it is. A store that writes to it throws.
Reads return `null` only for missing state, and storage failures must throw. For more
information, see [Supplied store contract](agentic-state.md#supplied-store-contract).

For incremental inputs, provide `agentic.cursorStore` or the state store's `cursors`
capability. Dogsled never falls back to local cursors when a supplied store lacks that
capability. Custom cursor stores need atomic ownership replacement to support
fresh-start takeover, and stores without it reject takeover.

After an uncertain warehouse response, inspect the publication receipt. Never replay
writes merely because the transport failed. Keep target changes and their receipt in
one transaction. Custom runners must preserve the connection and transaction rules of
their database. Prevent external writers from changing managed targets while publication
is active.

`experimentalAgenticProbe` is a test seam. Its publication callback isn't durable
confirmation, and it's unsuitable for incremental progress.

## Verify a host or executor change

Use deterministic fake providers and source adapters first. Cover malformed rows,
foreign keys, successful empty results, missing usage, cancellation, exhausted limits,
denied tools or sources, and repeated attempts. Exercise a restart with accepted work
and a commit whose response is lost. Multi-input executors must preserve named bundles
and completed-empty markers.

From this repository, run the relevant focused suites:

```bash
pnpm --filter @bobsled-inc/model-spec exec vitest run tests/unit/agentic
pnpm --filter @bobsled-inc/dogsled exec vitest run tests/unit/runtime/agentic-host.test.ts
```

To run the executor tests of the pair example, run `npm test` in
`examples/agentic-pairs`. These tests use fake providers. Before deployment, run the
credentialed warehouse integration suite for the chosen database and a small approved
live provider test. Local fake-provider tests don't prove cloud transaction support or
live credentials.

## What's next

- [Agentic model and executor contracts](agentic-contracts.md): schemas, wire bounds, and
  outcome rules.
- [Agentic execution state and restart](agentic-state.md): checkpoint stores, ownership,
  and lease recovery.
- [Agentic output publication](agentic-publication.md): receipts, recovery, and
  retention.
- [Agentic model discovery and dispatch](agentic-dispatch.md): graph discovery,
  concurrency, and agent loops.
