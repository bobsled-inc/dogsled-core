# Agentic output publication

This page describes how Dogsled publishes agentic model output to a database. It covers
the API, transaction and ownership rules, final checks, recovery, retention, and the
host tools that an agent loop can request. It's for integrators who embed Dogsled and
for maintainers of publication adapters.

Agentic models use the same selected integration and target names as derived models.
Built-in agentic publication supports five database integrations: DuckDB, PostgreSQL,
Snowflake, BigQuery, and Databricks. The shared materializer builds the replacement
SQL. A publication coordinator keeps commit receipts and handles restart recovery.

A processed key means that the executor completed that input. Publication replaces all
old rows for that key with its new rows. If the executor produced no rows, publication
deletes the old rows. Rows for keys that weren't processed stay. Empty input leaves the
target unchanged, including an absent target, which stays absent. Untouched rows keep
their metadata.

MySQL, Redshift, and pgvector are compiler targets. Dogsled has no built-in integration
runners for them, so agentic publication doesn't support them.

## Public API

Use the `@bobsled-inc/dogsled/model-spec/agentic` entry point:

```typescript
import {
  createSqlAgenticPublisher,
  executeAgenticRun,
  resolveAgenticModel,
} from '@bobsled-inc/dogsled/model-spec/agentic';

const publisher = await createSqlAgenticPublisher(integration);
try {
  const result = await executeAgenticRun(
    host,
    {
      resolved: resolveAgenticModel(model, host),
      integration: 'lake',
      target: 'main.pair_assessments',
      inputRef: 'undecided_pairs',
    },
    {
      projectDirectory,
      run: { id: savedRunId, mode: 'start' },
      publisher,
      // stateStore: suppliedStore,
    }
  );
  // result.publication === 'confirmed'
} finally {
  await publisher.close();
}
```

`AgenticHost` supplies `inputs`, `platform.models`, `prepare`, `executeAgent`, and
`supportedDialects`. The `tokensPerAssignment` option is deprecated and ignored by new
runs, so set limits in YAML instead. Preparation must honor the row, byte, and
cancellation bounds that its context passes. The executor can be a fake or a trusted
caller implementation. This API doesn't load a provider SDK or a CLI executor. Without
a publisher, `executeAgenticRun` returns accepted output with `publication: 'pending'`.

For a mixed model graph, pass the host. Dogsled selects and closes a publisher for each
model:

```typescript
await runProject(projectDirectory, {
  agentic: {
    run: { id: savedRunId, mode: 'start' },
    host,
  },
});
```

You can also supply `agentic.publisher`. In that case, the caller owns its lifetime.
The standalone factory also requires the caller to close the publisher. Derived models
before and after the agentic model use the regular runner. Downstream models start only
after confirmation. A supplied regular `state` also requires a supplied
`agentic.stateStore` or a configured `checkpoint_store` in `model-spec.yml`. The
`experimentalAgenticProbe.publish` callback is a test seam. It can't confirm durable
publication.

## Transaction and ownership

All adapters use shared processed-key SQL from the regular materializer module. The
stage contains untouched target rows plus the new accepted rows. Old target rows stay
in the database. They aren't loaded into JavaScript. The target update and receipt
commit together. A separate processed-key relation supports zero findings.

| Database   | Commit procedure                                            | Requirement                                                     |
| ---------- | ----------------------------------------------------------- | --------------------------------------------------------------- |
| DuckDB     | Dedicated connection transaction                            | Writable local file; exclusive access from other live instances |
| PostgreSQL | Dedicated connection transaction                            | Table and schema write permissions                              |
| Snowflake  | One scripting block with a transaction and rollback handler | Table and schema write permissions                              |
| BigQuery   | One multi-statement transaction job                         | Dataset and table write permissions; one compatible location    |
| Databricks | One `BEGIN ATOMIC` block                                    | Unity Catalog managed tables with catalog commits enabled       |

Databricks catalog commits are a Beta feature. Preflight checks table features and runs a
multi-table transaction before any executor work. Existing target tables must already have
this feature. Dogsled doesn't upgrade them. For more information, see the
[Databricks transaction requirements](https://docs.databricks.com/aws/en/transactions).

Snowflake, BigQuery, and Databricks can't create permanent tables inside this
transaction. As a result, a failed first publication can leave an empty target table.
It can't leave part of the new result rows. Existing targets keep all old rows if the
transaction fails. PostgreSQL uses the same generic setup procedure. DuckDB also
creates the first target inside its transaction.

Each target has a revision and an owner fence. A new claim changes the fence. Commit
advances the revision only for the expected revision and the current fence. The generic
adapters also check a fresh commit token inside the transaction. This proves that the
update happened in this attempt, even if a caller reuses a claim. A stale stage can't
overwrite a newer publication. A repeated committed operation reads its exact receipt
and makes no further change.

Snowflake, BigQuery, and Databricks submit each transaction as one statement or job.
This avoids reconnecting between `BEGIN` and `COMMIT`. PostgreSQL uses one dedicated
connection. Custom runner factories must preserve these semantics and must not replay
writes after an unknown response.

For DuckDB, each operation opens and closes a runner under a guard keyed by the
canonical file path. The host must exclude independently opened DuckDB instances while
publication runs. Network file systems and shared multi-host DuckDB files are outside
this contract.

For every database, the host must prevent external writes and schema changes to managed
targets, stages, and control tables during publication. This includes manual SQL and
other writers that don't use the publication coordinator.

Dogsled holds execution ownership through state confirmation. The coordinator checks
that ownership again before claims, intent storage, and publication. A supplied store
must keep the session exclusive for the whole operation, including warehouse calls. It
must not transfer ownership while a protected call is in flight. A warehouse fence
rejects a superseded warehouse owner, but it isn't an atomic transaction with the state
store. Checking a lease immediately before `COMMIT` can't close that cross-store gap.
Hosts with renewable distributed leases must provide an equivalent ownership guarantee
before they use this adapter.

## Checks and schema policy

Preflight runs under the saved run deadline and the exclusive state session. It checks
bindings, target schema, final-check SQL, and transaction support before executor calls.
For the generic adapters, it creates the destination schema if the schema doesn't
exist. DuckDB requires an existing target schema. An existing target must match the
output column order, names, types, and nullability. A mismatch requires an explicit
rebuild. Dogsled doesn't migrate schemas automatically.

The adapter maps scalar types to the database's native types. Structured values use
`JSON` in DuckDB and BigQuery, `JSONB` in PostgreSQL, and `VARIANT` in Snowflake and
Databricks. Identifiers use the shared dialect quoting helpers. Result rows and receipt
payloads use parameter bindings. Commit scripts copy the saved receipt from stage
metadata. They don't embed result values in SQL.

Final checks run against retained staging. They enforce declared non-null columns,
unique non-null grain, prepared-key membership for new rows, and authored checks. The
adapter reuses the model test and expectation SQL generators. Supported tests are
`not_null`, `unique`, and `accepted_values`, with their required column and values.
Supported expectations are `primary_key`, `non_null`, `unique`, `in_range`, `regex`,
`schema_contains`, `row_count_between`, and `accepted_values`. All supported final
checks gate publication.

Preflight rejects the following before executor calls:

- Warning-severity expectations, because the publisher contract has no warning result
  channel.
- Custom SQL tests and custom or expression expectations.
- Tests and expectations that have missing fields or that reference unknown output
  columns.

Each authored rule runs independently, including repeated tests on the same column.
Preflight runs the generated check SQL against an empty typed scratch relation and then
removes that relation. A bound scalar probe validates each regex with the selected
database, even when an empty scan skips evaluation. Invalid dialect syntax or
incompatible column types fail before executor calls. Preflight validates SQL capability,
not whether an empty sample satisfies the authored rule. Check queries return one
violation count with a two-row limit. Malformed or failed results leave the target
unchanged and retain the stage.

## Recovery and cancellation

`AgenticPublicationIdentitySchema`, `AgenticPublicationIntentSchema`, and
`AgenticPublicationReceiptSchema` define the saved contracts. They bind the run, frozen
definition, target, output schema, accepted results, explicit processed keys, operation
ID, stage, and expected target version. The confirmed version advances exactly once.
Matching only an operation ID never proves success. Processed keys come only from
accepted output work: a key whose work failed for good isn't processed, so its earlier
target row stays.

Dogsled can read version 1 snapshots that have `publication: 'pending'`. Two atomic
checkpoint commands add the `prepared` and `confirmed` publication states. Supplied
stores must apply the exported `applyAgenticCheckpoint` function under their own atomic
write. Dogsled checks uncertain checkpoint responses against the complete expected
snapshot.

Resume with the same run ID and `mode: 'resume'`. Dogsled doesn't repeat accepted
assignments. If an intent exists, the runner inspects its exact warehouse receipt before
it attempts publication. This recovers from a crash after the target `COMMIT` but
before local confirmation. A receipt can confirm an already committed operation after
the current deadline has passed. An explicit retry of pending publication saves a new
execution window before it tries to publish again, and it still checks existing
receipts first. Retries never reset token limits or accepted results. A stale prepared
target version requires a new run after inspection. The runner doesn't silently rebase
its stage.

Dogsled forwards cancellation to warehouse calls. If the response to `COMMIT` is lost or
cancelled, the coordinator inspects the receipt without the cancelled signal before it
decides the result. It never treats an unknown response as proof of rollback. Dogsled
saves a confirmed commit even when cancellation happened near `COMMIT`. Cancellation
still stops the caller and downstream dispatch. If receipt inspection fails,
publication remains unconfirmed, and you must resume the run.

## Retention and limits

The adapters retain stages after failures, uncertain responses, and success. The
default limit is 32 manifests: per database for DuckDB, and per target for the other
adapters. Incomplete stages count toward the generic adapter limit. Each full stage can
contain at most 1,000,000 rows by default, including untouched rows. `maxRetainedStages`
accepts values from 1 to 1,024. `maxStageRows` accepts values from 1 to 10,000,000. The
run's state store limits bound new rows and processed keys, as they bound the input.
For more information, see [Row store limits](agentic-state.md#row-store-limits). The
host must also enforce a database disk quota. Stages don't expire automatically.

DuckDB stores private tables in `_dogsled_agentic_publication`. The other adapters
store private tables beside the target by default, with names that start with
`_dogsled_pub_`. A configured checkpoint schema overrides that schema name within the
output database or catalog. For more information, see
[Warehouse checkpoints](agentic-state.md#warehouse-checkpoints). This keeps BigQuery
data in the selected dataset and Databricks data in the selected catalog and schema.
Stage names use bounded operation digests.

To clean up publication tables, follow these steps:

1. Stop all writers.
1. Back up the database and the execution state.
1. Remove only the stage tables, processed-key tables, and manifest rows that are
   confirmed and that you no longer need.

Keep receipts and target control tables for the full recovery period. Don't remove a
pending stage that a retry needs. Dogsled has no broad cleanup command.

## Host tools

An `agent_loop` step can request tools from its host executor:

```yaml
execution:
  mode: agent_loop
  tools: [web_search, web_fetch]
```

These names don't refer to Dogsled sources. Dogsled carries them in the assignment's
optional `allowed_tools` field. The host declares `supportedTools` when it creates its
agentic host. Dogsled rejects unsupported names before preparation. A direct `llm_call`
can't request tools. When `tools` is omitted, an agent loop uses the host's approved
`supportedTools`. An explicit list restricts access. Use `tools: []` to turn off extra
tools. A host with no declared tools provides no extra tools.

The host owns each implementation, its credentials, permission checks, cancellation,
call limits, and audit records. Declaring a tool doesn't grant permission. Executors
must expose and dispatch only declared, permitted tools, and must fail if a requested
tool is unavailable. Dogsled doesn't execute host tools or verify their provider calls.

Tool evidence uses the declared tool name as `source`, a returned reference as
`reference`, and the tool's actual retrieval time as `retrieved_at`. Hosts that need
proof of retrieval must check these claims against tool results. Dogsled validates the
evidence shape and the allowed name. It doesn't prove that a URL was fetched. Saved tool
declarations are part of checkpoint identity. Changing the effective selection,
including host defaults, requires a new run. Resume rejects a changed selection instead
of silently granting new tools.
