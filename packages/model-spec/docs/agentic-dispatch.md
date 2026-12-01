# Agentic model discovery and dispatch

This page explains how Dogsled finds agentic models in a project, places them in the
model dependency graph, and dispatches their work to an AI executor. It's for
maintainers and for integrators who embed Dogsled and supply a host or an executor.

Dogsled recognizes `model_kind: agentic` in the model dependency graph. A derived
model can prepare an agentic model's input, and another derived model can reference
its declared output columns, including Dogsled metadata. Agentic plans
don't enter the SQL compiler. `compileProject` returns agentic definitions in
`agenticPlans`, separately from generated SQL, and the SQL-only CLI compiler rejects
agentic models instead of writing an empty SQL file.

Execution accepts a fake executor or one that the caller supplies.
[Database publication](agentic-publication.md) commits output and receipts atomically
through `agentic.host` and an automatically selected publisher. An explicit
`agentic.publisher` overrides that selection. The experimental probe
(`experimentalAgenticProbe`) is a test seam for dispatch tests.
[Execution state and restart](agentic-state.md) describes the durable checkpoints,
which use local or supplied storage. Graphs that contain only derived models use the
ordinary runner.

## Graph and discovery

Agentic `sources` aliases can reference dotted source names or upstream models. A
reference that equals the agentic model's own name means its previously published
output. It doesn't create a dependency on itself. Other cycles and missing references
fail validation.

The model's selected output step supplies its public column schema, so authors don't
repeat that schema on downstream derived models. Model selectors keep their usual
meaning: a bare name selects that model, and `+name` also selects its upstream
dependencies. Host manifest discovery follows the same agentic edges and leaves the
shape of externally supplied model metadata unchanged.

Pipeline discovery infers an agentic model's warehouse from the source aliases that its
steps use as prepared inputs. A live API source that only a source tool uses doesn't
change that warehouse. Tool-only upstream models remain dependencies but don't select
compute. As a result, a warehouse-backed model can read Notion or another API during an
agent loop without an explicit execution engine. Validation and compilation keep the
project source registry for agentic contexts, so tool sources on other connections stay
resolvable. Source access still follows the aliases that each agentic step authorizes.

Library consumers of `DagNode.parsedSpec` must check `model_kind` before they read
SQL-only fields such as `source`, `joins`, or `columns`. Agentic output columns come
from the selected plan step instead.

Lineage keeps the model dependencies and the declared agentic output columns. It marks
their column provenance as incomplete, because an AI result has no SQL expression from
which to infer which upstream columns it used.

## Probe responsibilities

A programmatic host opts in through `RunProjectOptions.experimentalAgenticProbe`. The
host supplies:

- The warehouse dialects that its probe supports.
- Normalized input column schemas and `platform.models` profiles.
- Optional `concurrency`, `minDispatchIntervalMs`, and `priceUsage` settings.
- A bounded input preparation callback.
- An executor that implements the public `ExecuteAgent` contract.
- A provisional publication callback that finishes before downstream SQL starts.

The coordinator validates the selected model definitions and host capabilities before
execution. It processes one prepared row per group, calls the executor within the host
concurrency limit, validates each outcome, and checks spend caps and cancellation. The
default concurrency is 1. The host must honor the supplied bounds and signal during
preparation and publication. A callback interface doesn't make arbitrary host code
safe.

An executor failure, malformed result, foreign key, invalid metadata, cancellation, or
exhausted limit prevents downstream work from using that model's new output. A
successful result with zero findings is different from failed work. When the
publication seam replaces old findings, it must use the completed keys separately from
the result rows. Empty prepared input is a successful no-op.

The publication callback has the shape `publish(context, rows, processedKeys)`. For
example, reassessing pair A with no findings supplies an empty `rows` array and
`processedKeys: [{ pair_id: 'A' }]`. A host can remove the old findings for A and keep
the other pairs. It must not infer completed work from the `rows` array.

## A fake executor

The following deterministic executor returns a fixed assessment for the prepared-pair
model in the [contracts guide](agentic-contracts.md#model-definition). Its usage
values are synthetic test data:

```typescript
import type { ExecuteAgent } from '@bobsled-inc/dogsled/model-spec/agentic';

const fakeExecutor: ExecuteAgent = async ({ assignment, budget }) => {
  const pairId = assignment.group_key.pair_id;
  if (typeof pairId !== 'string') throw new Error('Expected a pair_id group');
  const reservation = await budget.reserve(100);
  const usage = {
    status: 'measured' as const,
    input_tokens: 10,
    output_tokens: 2,
    total_tokens: 12,
  };
  await budget.settle(reservation, usage);
  return {
    contract_version: 2,
    attempt_id: assignment.attempt_id,
    status: 'succeeded',
    rows: [
      {
        pair_id: pairId,
        assessment: 'Needs review',
        _dogsled_evidence: null,
        _dogsled_confidence: null,
        _dogsled_reason: null,
      },
    ],
    usage,
  };
};
```

Supply this executor as `experimentalAgenticProbe.executeAgent`, with the host's
bounded preparation and provisional publication callbacks. The fake makes no provider
calls and doesn't publish to a warehouse.

## Supported plans and limits

The runner supports ordered map and reduce steps in `llm_call` or `agent_loop` mode.
Reduce steps can combine several earlier steps. A loop requires a trusted source
adapter. For multi-step authoring, see the
[step reference](../../../docs/reference/advanced/agentic-model-reference.md#step-fields).
Unsupported plans and warehouse capabilities fail before work begins. The runner for
mixed graphs rejects authored agentic skills and explicit model-level `execution` or
`publish` settings in the selected graph. The experimental probe also rejects authored
`tests` and `expect` checks. Durable publication supports the subset that the
[publication guide](agentic-publication.md#checks-and-schema-policy) lists.

The probe uses the contract bounds for rows and serialized data, and it doesn't
silently truncate oversized input or output. It supplies cancellation and a shared run
deadline. Unknown usage keeps the attempt's estimated charge, as
[Concurrent assignments](#concurrent-assignments) describes.

Agentic execution checkpoints are separate from regular model completion. Dogsled saves
them in the store that [Where state is stored](agentic-state.md#where-state-is-stored)
selects. A successful publication probe is evidence of that test only. It isn't a
durable warehouse publication receipt. A CLI run without the required host capability
fails with an error that names what's missing.

For assignment and outcome fields, see
[Agentic model and executor contracts](agentic-contracts.md). For storage, limits, and
recovery, see [Agentic execution state and restart](agentic-state.md). For durable
processed-key replacement and receipt reconciliation, see
[Agentic output publication](agentic-publication.md).

## Concurrent assignments

Set `concurrency` on the host to run 1 to 64 assignments at the same time. The default
is 1. Set `minDispatchIntervalMs` to a value from 0 to 60,000 milliseconds to space
assignment starts, including retries. The default is 0. This spacing applies to one
model run in one process. It isn't a provider-wide rate limiter.

The CLI exposes these settings as `--agent-concurrency` and
`--agent-min-dispatch-interval-ms`. They don't change assignment data, so a caller can
change them when it resumes a run. They also leave token charges and assignment attempt
limits unchanged. An explicit retry opens a new execution window. Automatic lease
recovery doesn't extend that window.

Spend caps and deadlines are optional. Before each executor call, the coordinator saves
the attempt with its input estimate as a charge, and it starts a call only while the run
is under its spend caps. At a cap, it starts nothing new, lets active calls finish,
saves their answers, and then fails with `spend_cap_reached`. Measured usage replaces
the estimate. Unknown or interrupted usage keeps it. For more information, see
[Optional execution limits](agentic-contracts.md#optional-execution-limits). Runs saved
with the older reservation accounting keep its rules when you resume them.

Calls can finish in any order. One coordinator saves each returned result and its usage
before it counts that work as complete. It serializes checkpoint changes so that
parallel calls don't overwrite each other's state. Final results follow prepared input
order. A required failure stops new calls and cancels active calls. Executors must
honor cancellation: Dogsled waits for them to settle before it releases the store.
Dogsled doesn't accept outputs that arrive after cancellation, and their attempts
remain charged. Each execution window includes preparation, dispatch waits, and
assignment retries. A later explicit retry starts a new window.

Concurrency doesn't change the preparation bounds. Each input holds at most what the
run's state store holds: 1,000 rows and 1 MiB by default, or 10,000 rows and 16 MiB on
the [row store](agentic-state.md#row-store-limits) on DuckDB, PostgreSQL, and
Snowflake. The per-value limit applies to each row. Built-in preparation requests one
extra row and rejects overflow instead of truncating, except for incremental inputs,
which Dogsled processes in ordered batches. For more information, see
[Incremental agentic inputs](../README.md#incremental-agentic-inputs). DuckDB
publication inserts up to 128 rows and 4,096 bindings per batch inside the publication
transaction. Other built-in SQL publishers insert in bounded batches too. Acceptance
checkpoints are saved for each attempt, so batching publication doesn't delay saving
completed work.

Dogsled doesn't schedule distributed workers or run the models of a DAG concurrently.
Hosts must prevent conflicting runs of the same output.

## Agent loops

A loop uses the same preparation, saved state, retries, and publication path as other
steps. A loop can read scoped sources and use host tools that the host declares. To
make a step a loop, set its `execution.mode` to `agent_loop`. The model's source
aliases define the available reads. The step's optional `context_sources` list narrows
them. An empty list permits no reads. Omission allows reads from all declared model
sources. Assignment payloads contain the actual source references.

The following step reads its prepared rows from `pages`, allows context reads only from
`blocks`, and turns off extra host tools:

```yaml
source: { ref: pages }
map: { over: pages, group_by: [page_id] }
execution: { mode: agent_loop, tools: [] }
context_sources: [blocks]
```

The model-level `sources` field defines both aliases. The step-level `sources` spelling
is deprecated. Dogsled accepts it in existing configurations and saved runs. In new
configurations, use `context_sources`. Setting both fields is an error. Rename
the field in the next model revision; don't rewrite saved run definitions.

An API source that's used only as a tool remains in the DAG but doesn't become a SQL
input that Dogsled hydrates before the run. Prepared inputs select the output
integration. A tool can use another connection. Table and model dependencies still run
first.

The CLI source adapter uses the existing source request mapping and credentials. Table
reads return declared columns only. API reads and searches use the existing query
interface and keep source filters. Paid API sources need explicit authorization
through the `--agent-allow-billable-source` flag, which takes a source reference.
Text that the model generates can't grant that authorization.

The host gateway rejects undeclared sources, write operations, invalid JSON, oversized
responses, and calls after the assignment completes. The CLI adapter also checks
source-specific arguments and limits reads to 100 rows and 64 KiB. A source with a
pinned filter supports read but not search, because the query layer can't combine a
filter with free-text search. Each rejection reaches the executor as a safe reason,
such as which argument to fix. The reference loop reports it to the model, which can
try again. Only policy violations fail the assignment. These reads are bounded, so they
don't promise exhaustive source coverage.

The reference loop is in `examples/agentic-pairs/loop-executor.mjs`. It uses structured
read, search, and finish decisions. It doesn't evaluate model-generated code or expose
a shell, arbitrary SQL, files, or direct URL fetching to the model. Both this executor
and any supplied local module are trusted host code. Dogsled doesn't provide an OS
sandbox for an untrusted module. Retrieved text can't add capabilities to the reference
loop.
