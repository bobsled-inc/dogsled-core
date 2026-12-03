# Operate agentic models

<!-- last-reviewed: 2026-11-30 -->

This page describes how to run, resume, store, and clean up agentic models. It's for
operators who run an agentic model in production.

To write your first agentic model, see [Agentic models](../../guides/agentic-models.md).
For every model field, see the
[agentic model YAML reference](agentic-model-reference.md). Keep the model definition,
executor version, run ID, checkpoint storage, and output location together in your
deployment records.

## CLI options

`dogsled model run` accepts the following options for agentic models:

| Option                                     | Meaning                                                                                                              |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--agent-executor PATH` or `typesafe`      | A trusted local module that exports `executeAgent`, or `typesafe` for the built-in TypeSafe classification executor. |
| `--agent-run-id RUN_ID`                    | The run ID. Without it, Dogsled generates a UUID.                                                                    |
| `--agent-resume`                           | Resume the saved run with this ID. Requires `--agent-run-id`.                                                        |
| `--agent-retry-failed`                     | With `--agent-resume`, retry assignments that were saved as not retryable.                                           |
| `--agent-max-cost USD`                     | The spend cap for this invocation, in US dollars. Overrides `limits.max_cost_usd`.                                   |
| `--agent-tokens-per-assignment N`          | Deprecated. New runs ignore it.                                                                                      |
| `--agent-concurrency N`                    | The number of active assignments, from 1 to 64. The default is 1.                                                    |
| `--agent-min-dispatch-interval-ms N`       | The minimum time between assignment starts, from 0 to 60,000 milliseconds. The default is 0.                         |
| `--agent-allow-billable-source SOURCE_REF` | Allow paid queries for this source. Repeat the option for each source.                                               |

The other agent options require `--agent-executor`. For structured output, add `--json`
or `--yaml`. With `--dry-run`, Dogsled prints the plan without calling the executor or
publishing output. `dogsled model compile` writes SQL only for SQL models and skips
agentic models, so run agentic models with `dogsled model run`.

Concurrency and spacing apply within one model run in one process. Spacing includes
retries, but it doesn't limit the internal calls of an agent loop or other processes.
Concurrency doesn't raise the run's spend cap, but it does raise how far a run can go
over the cap, because work that's already running when the run reaches the cap still
finishes. For more information, see [Limits](agentic-model-reference.md#limits).

When you stop a run with Ctrl+C, `kill`, a CI cancellation, or a container stop,
Dogsled cancels it: it starts no new work, signals active calls to stop, waits for them
to finish, and keeps the answers that it already saved. The CLI then tells you how to
continue: run the same command again with the same `--agent-run-id`.

## Start, resume, or start fresh

To make a run recoverable after a restart, give it an explicit ID:

```bash
dogsled model run +pair_assessments --integration local \
  --agent-executor ./executor.mjs --agent-run-id pairs-20260923 --json
```

To continue saved work, keep that ID and add `--agent-resume`:

```bash
dogsled model run +pair_assessments --integration local \
  --agent-executor ./executor.mjs --agent-run-id pairs-20260923 \
  --agent-resume --json
```

With `--agent-resume`, the run fails with `run_not_found` if no run with that ID is
saved. Without `--agent-resume`, the same ID also continues a saved run, and it starts
a new run when none is saved.

Dogsled reuses the frozen inputs and accepted results of the agentic model. An
unfinished assignment starts again, including its whole agent loop. Dogsled doesn't
restore the loop's conversation or remote session. Calls that ran before a crash but
didn't save their result can run again, and the provider can bill them again. Upstream
and downstream SQL models follow the rules of the regular model runner.

Each invocation that continues a saved run gets a new execution time window. Spend and
attempt counts carry over. The default is three attempts per assignment; library hosts
can set one to ten. Dogsled retries a failed outcome automatically only when the
executor marks it as retryable. Automatic retries and lease recovery don't extend the
current time window. To retry an assignment that the executor marked as not
retryable, fix the cause and add `--agent-retry-failed` to the resume.

By default, a row that fails for good doesn't stop the run: Dogsled leaves it out,
publishes the rest, keeps the row's earlier output and prints a warning. The next run
tries the row again. A resume doesn't call a row again once it has failed for good,
unless you add `--agent-retry-failed`. In a plan with several steps, that retry
reaches only rows of the step that's running: a row of an earlier step stays failed
once a later step has read that step's results. For more information, see
[Rows that fail](agentic-model-reference.md#rows-that-fail).

Spend caps can change between invocations: raise `limits.max_cost_usd` or
`limits.tokens`, or pass `--agent-max-cost`, and resume. A changed model definition,
model profile, timeout, target, input schema, tool selection, or attempt setting
conflicts with a saved run, so start a new ID for changed work. Reusing an ID doesn't
start a new batch. Concurrency and dispatch spacing can change on resume, because they
don't change assignment data.

For an incremental model, a fresh ID can take over an unfinished batch only when
Dogsled acquires the old checkpoint exclusively and permanently marks it superseded.
Dogsled keeps the last committed cursor, reads the inputs again, and doesn't reuse the
old unpublished results, so a takeover can cost more than a resume. A live owner
blocks the takeover. A superseded run can't resume or publish.

If the old run has prepared or confirmed publication, resume that run first, because
its write might already have succeeded. Dogsled checks the saved receipt instead of
assuming that a lost response means a rollback. Don't delete state to get around this
check.

## Incremental inputs

To process a prepared input in batches, add a cursor to its alias:

```yaml
sources:
  pairs:
    ref: candidate_pairs
    incremental:
      cursor_field: updated_at
```

The first batch reads all selected input. Each later batch reads rows whose cursor is
strictly greater than the cursor of the last successfully published batch. Dogsled
freezes rows and their maximum cursor values together. The shared cursor advances only
after publication is confirmed, even when completed assignments return no findings.
Use a new run ID for each batch.

The cursor column must be a non-null number, integer, date, or UTC timestamp. Hosts
must keep timestamp precision. Rows that arrive later with an older or equal cursor
value aren't selected. A deletion needs an explicit input record. Dogsled filters each
input separately, so prepare complete groups upstream when later steps need unchanged
context rows too.

Cursors belong to prepared inputs, not to sources that the model only reads for
context. Changing input references or cursor fields conflicts with saved progress and
requires an explicit migration. Dogsled rejects `--full-refresh` for incremental
agentic models, because it isn't a cursor reset command. There's no general CLI
command to reset a cursor. Plan a migration, and keep the recovery records, before you
change progress storage.

## What gets published

Publication replaces old rows for the complete set of processed keys, and keeps rows
for keys outside that set. The model's grain identifies output rows; its
materialization keys identify the records whose old findings Dogsled replaces.

The following table shows how each outcome affects the target:

| Outcome                                     | Effect                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| All required assignments complete with rows | Dogsled replaces the findings for their processed keys.                    |
| An assignment completes with no rows        | Dogsled removes the old findings for its processed keys.                   |
| Prepared input is empty                     | The run succeeds without changes; an absent target stays absent.           |
| Required work fails or a final check fails  | Dogsled publishes no new findings.                                         |
| The commit response is lost                 | On recovery, Dogsled reads the receipt before it decides to publish again. |

Publication waits for every step to complete, and downstream SQL starts only after
Dogsled confirms it. An `insufficient_evidence` outcome can be completed work, but
Dogsled never turns an execution failure or a cancellation into a successful empty
answer. A failed first publication can leave an empty target on some databases, but
never part of the new findings.

An existing target's columns must match in name, order, type, and nullability. Output
schema changes need an explicit rebuild or migration, because Dogsled doesn't migrate
the table.

## Storage and database support

The following table shows which output databases support built-in publication, and
whether the run's checkpoints can live in the same database through `checkpoint_store`:

| Output database | Built-in publication                    | `checkpoint_store` in the same database                 |
| --------------- | --------------------------------------- | ------------------------------------------------------- |
| DuckDB          | Yes, to a persistent local file         | No: a DuckDB `checkpoint_store` needs a file of its own |
| PostgreSQL      | Yes                                     | Yes                                                     |
| Snowflake       | Yes                                     | Yes                                                     |
| BigQuery        | Yes                                     | Yes                                                     |
| Databricks      | Yes, with required transaction features | Yes, with required transaction features                 |
| ClickHouse      | No                                      | No                                                      |

SQL compiler support for another dialect doesn't mean that agentic publication supports
it. BigQuery needs a compatible location for the transaction. Databricks needs Unity
Catalog managed tables with catalog commits turned on; before any agent call, a
preflight check confirms that the target supports the transaction. For connection and
transaction requirements, see
[Agentic publication](../../../packages/model-spec/docs/agentic-publication.md).

By default, Dogsled keeps execution checkpoints on the local disk under
`.dogsled/model-spec/`, whatever the output database: one DuckDB file for each run
when `@duckdb/node-api` is installed, and JSON files otherwise. For more information,
see
[where state is stored](../../../packages/model-spec/docs/agentic-state.md#where-state-is-stored).
Keep that directory on persistent local storage across restarts. Local locking
supports one host, not network file systems or several hosts. For DuckDB output, keep
the database file too: it holds the output, the receipts, and the shared input cursors.
During publication, prevent independent live DuckDB instances and other writers from
changing managed targets.

For workers that move between machines, configure `checkpoint_store` in
`model-spec.yml`. `checkpoint_store` also accepts a
[DuckDB integration](../../../packages/model-spec/docs/agentic-state.md#duckdb-checkpoint-store),
and a library host can supply the
[warehouse row store](../../../packages/model-spec/docs/agentic-state.md#warehouse-row-store)
instead of this setting. The following example keeps checkpoints in the
`track_checkpoints` schema of the `analytics_warehouse` integration:

```yaml
checkpoint_store:
  integration: analytics_warehouse
  schema: track_checkpoints
  lease_seconds: 300
```

`checkpoint_store` accepts the following fields:

- `integration`: an integration in the project.
- `schema`: the schema for the checkpoint tables.
- `database`: optional, and only for Snowflake.
- `lease_seconds`: optional, from 10 to 600 seconds. The default is 120.
- `retention_days`: optional, from 1 to 3,650 days, and only for a DuckDB integration.

A longer lease tolerates warehouse queues, but it also delays recovery after a crash.
Each checkpoint statement can wait in a queue or run for up to half the lease. After a
longer statement, Dogsled waits for the lease to expire and retries, up to twice, and
then stops the run with `lease_lost (statement_timeout)`, which you can resume. The
lease doesn't extend the model timeout. If the configured store is invalid, the run
fails; Dogsled doesn't fall back to local files.

The checkpoint schema needs permissions to create schemas and tables, and to select,
insert, update, and delete rows. It holds frozen inputs, intermediate findings,
accepted results, and usage. The encoding of checkpoint payloads isn't encryption, so
apply your normal data access, encryption, and retention policies. A configured
checkpoint schema also names the publication storage in the output database or
catalog. The final model output still goes to its configured destination.

After a lease loss, Dogsled cancels active work and can try to recover twice, by
acquiring ownership and reloading the saved state. It doesn't take a live lease from
another worker. Shared incremental cursors follow the checkpoint configuration: a
supplied store must support cursors, or the host must supply a cursor store.

## Retention and cleanup

The file store allows 100 retained runs, 16 MiB for each file, 2,000 directory
entries, and 256 MiB for the whole directory. Warehouse snapshots are also bounded.
Publication keeps its stages after both success and failure. By default, it keeps up
to 32 manifests (for each database on DuckDB, and for each target elsewhere) and
1,000,000 rows in a full stage, including untouched rows. Host APIs can set bounded
overrides.

Runs that Dogsled saves as rows expire, in DuckDB and in the opt-in
[warehouse row store](../../../packages/model-spec/docs/agentic-state.md#warehouse-row-store):
Dogsled removes a run 30 days after its last write, unless the run still needs
publication or cursor recovery. That includes failed runs, so a failed run that you
resume after that period starts again. A DuckDB `checkpoint_store` can change the
period with `retention_days`. For more information, see
[Row layout](../../../packages/model-spec/docs/agentic-state.md#row-layout).

Nothing else expires automatically, and no command cleans up all state. Stop writers,
back up state and database storage, and keep pending runs, referenced snapshots,
receipts, and control tables for your recovery period. Remove only artifacts that you
have proven are unnecessary. For the rules of each store, see
[checkpoint cleanup](../../../packages/model-spec/docs/agentic-state.md#local-files-ownership-and-retention)
and
[publication retention](../../../packages/model-spec/docs/agentic-publication.md#retention-and-limits).

## Troubleshooting

The following table lists common problems and what to do about them:

| Symptom                                                 | Check and next step                                                                                                                                  |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Agentic execution requires an agentic host`            | Pass `--agent-executor`, or set `agentic.host` in the library API.                                                                                   |
| Model profile missing                                   | Match `llm.profile` to a role under `platform.models` in `dogsled.yml`.                                                                              |
| Input or output limit exceeded                          | Select less work upstream. Don't truncate a group or advance past omitted rows.                                                                      |
| `spend_cap_reached`                                     | Raise the cap and resume. Dogsled keeps saved answers and doesn't repeat them.                                                                       |
| `estimate_exceeds_cap`                                  | The first step's input alone is over the cap. Raise the cap or select fewer rows.                                                                    |
| `pricing_unknown`                                       | Dogsled has no built-in price for the model. Use `limits.tokens` as the cap instead.                                                                 |
| Assignment failed after N attempts                      | Read the error kind and code in the message, fix the cause, and then follow the printed hint.                                                        |
| `too_many_failed_rows`                                  | Fix the cause and resume with `--agent-retry-failed`, which restarts the count, or raise `limits.max_failed_rows` (`"100%"` accepts all) and resume. |
| `auth` error `auth_failed` from the reference executors | Fix the profile's API key, and then resume with `--agent-resume --agent-retry-failed`.                                                               |
| `run_in_progress`                                       | Another process is running this ID. Wait for it or stop it, and then resume.                                                                         |
| `run_not_found`                                         | No run with this ID is saved. Check the ID, or run without `--agent-resume`.                                                                         |
| `source_access_denied`                                  | The executor kept requesting a source or operation that the step doesn't allow. Check `context_sources`.                                             |
| `too_many_rows`, `row_too_large`, `batch_too_large`     | The message names the input and the limit. Select fewer rows, or use an incremental input.                                                           |
| `cursor_tie_too_large`                                  | Use a cursor field with more distinct values, such as a more precise timestamp or an ID.                                                             |
| `more rows are waiting`                                 | An incremental run processed one batch. Run the model again for the next batch.                                                                      |
| Checkpoint conflict (`definition_changed`)              | Restore the matching definition and settings, or start a new run for the new definition.                                                             |
| Cursor busy or active owner                             | Wait for the owner or resume its run. A fresh start can't take a live lease.                                                                         |
| Old run must resume                                     | Resume the old run to reconcile its prepared or confirmed publication before another batch starts.                                                   |
| Source or tool denied                                   | Check aliases, `context_sources`, the host's `supportedTools`, and paid-source approval.                                                             |
| Target schema mismatch                                  | Plan an explicit migration or rebuild of the target, and a fresh run.                                                                                |
| Final check fails                                       | Inspect the retained stage findings and the authored check. The old target stays intact.                                                             |
| Supplied regular state requires a checkpoint store      | Configure `checkpoint_store`, or supply `agentic.stateStore`.                                                                                        |
| `skills`, `execution`, or `publish` rejected            | Agentic models don't support these fields. Remove them; the output goes to the model's target.                                                       |

Keep raw provider errors and source responses out of public logs. For custom hosts,
trusted diagnostic causes can contain private data, so remove sensitive details before
you log them. The [host guide](../../../packages/model-spec/docs/agentic-hosts.md)
explains which checks belong to the executor and which to the source adapter.
