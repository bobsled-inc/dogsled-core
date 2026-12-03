# Agentic model YAML reference

<!-- last-reviewed: 2026-11-30 -->

This page describes every field of an agentic model file, which uses
`spec_version: '0.2'` and `model_kind: agentic`. It's for authors who need the exact
contract.

To write your first agentic model, see [Agentic models](../../guides/agentic-models.md).
To run, resume, and store agentic models, see
[Operate agentic models](agentic-model-operations.md). Model files live in the
project's models directory, usually `models/`.

## Model fields

An agentic model file has the following top-level fields:

| Field                              | Required | Meaning                                                                           |
| ---------------------------------- | -------- | --------------------------------------------------------------------------------- |
| `spec_version`                     | Yes      | `'0.2'`                                                                           |
| `type`                             | Yes      | `model`                                                                           |
| `model_kind`                       | Yes      | `agentic`                                                                         |
| `name`                             | Yes      | The model identifier.                                                             |
| `description`                      | Yes      | What the model does.                                                              |
| `grain`                            | Yes      | The columns that uniquely identify an output row.                                 |
| `sources`                          | Yes      | One to 256 aliases, each with a `ref` and an optional `incremental.cursor_field`. |
| `llm.profile`                      | Yes      | The default model role, a name under `platform.models` in `dogsled.yml`.          |
| `limits`                           | No       | Run spend caps and timeout. See [Limits](#limits).                                |
| `plan.steps`                       | Yes      | One to 256 steps, in dependency order.                                            |
| `output.from`                      | Yes      | The ID of the step whose rows Dogsled publishes.                                  |
| `materialization.type`             | Yes      | `table`                                                                           |
| `materialization.strategy`         | Yes      | `replace_processed_keys`                                                          |
| `materialization.keys`             | Yes      | The columns that identify the processed records to replace.                       |
| `target_schema`, `target_database` | No       | The output location, under the normal model target rules.                         |
| `tests`, `expect`                  | No       | Supported final checks that must pass before publication.                         |

Dogsled rejects unknown fields. Alias and step names must be unique, ignoring case,
and step names must also differ from aliases. References and key names must use the
declared spelling.

An alias can reference a source, an upstream model, or this model's own name. A
self-reference reads the previously published target, and it's empty before the first
publication. A self-reference doesn't form a dependency cycle. Dogsled rejects
other dependency cycles.

The schema accepts the model-level `execution` and `publish` fields that SQL models
use, but agentic runs reject them, because agentic models don't support
cross-warehouse execution or publishing. Step-level `execution` is required and has a
different purpose.

## Step fields

Each item in `plan.steps` has the following fields:

| Field                               | Required    | Meaning                                                                  |
| ----------------------------------- | ----------- | ------------------------------------------------------------------------ |
| `id`                                | Yes         | A unique step identifier.                                                |
| `source.ref`                        | Yes         | A source alias or an earlier step. It must equal the first `over` input. |
| `map` or `reduce`                   | Exactly one | Input selection and grouping.                                            |
| `map.over`                          | Map only    | One source alias or earlier step ID.                                     |
| `reduce.over`                       | Reduce only | One earlier step ID, or a list of earlier step IDs.                      |
| `group_by` inside `map` or `reduce` | Yes         | A nonempty list of grouping columns.                                     |
| `execution.mode`                    | Yes         | `llm_call` or `agent_loop`.                                              |
| `execution.tools`                   | No          | Extra host tool names for an agent loop.                                 |
| `context_sources`                   | No          | The source aliases that an agent loop can read for extra context.        |
| `llm.profile`                       | No          | A model role that overrides the model's default profile for this step.   |
| `limits`                            | No          | Deprecated per-assignment limits. New runs ignore them.                  |
| `instructions`                      | Yes         | Nonempty instructions, up to 65,536 characters.                          |
| `columns`                           | Yes         | One to 256 output business columns.                                      |
| `classification.choices`            | No          | Two to 255 named choices for a classification step.                      |
| `skills`                            | No          | Accepted by the schema, but agentic runs reject a step that sets it.     |

Every step must return the grouping and materialization keys of its inputs as non-null
columns with the same types. The input key columns must be non-null scalars too. The
selected output must contain every grain and replacement-key column as a non-null
scalar. For intermediate steps, Dogsled uses the model grain when those columns exist;
otherwise it uses the grouping and replacement keys together.

A direct call (`llm_call`) makes one model call and has no source callback or extra
tools. An agent loop (`agent_loop`) can make several calls and use authorized context
sources and host tools. The executor must support the chosen mode and any
classification contract.

A classification step must be a `map` step with `execution.mode: llm_call`, no tools,
skills, or context sources, and exactly these columns: the `group_by` keys, a non-null
string column named `choice`, and a non-null number column named `confidence`.
Classification requires a model role whose provider is `typesafe`, and a `typesafe`
role requires classification.

### Context sources and host tools

The following table shows what each setting allows when you omit it, set it to an
empty list, or list names:

| Setting           | Omitted                              | Empty list            | Nonempty list              |
| ----------------- | ------------------------------------ | --------------------- | -------------------------- |
| `context_sources` | All declared model source aliases    | No extra source reads | Only the named aliases     |
| `execution.tools` | The host's approved `supportedTools` | No extra host tools   | Only named supported tools |

Step-level `sources` is a deprecated alias for `context_sources`; using both is an
error. These declarations don't grant credentials or approve paid calls. Host tools
need implementations and authorization for each call in the executor host. Changing
the effective tool set changes the checkpoint identity, including when a host changes
its defaults.

## Limits

The following example sets all three run limits:

```yaml
limits:
  max_cost_usd: 25
  tokens: 2000000
  timeout_seconds: 3600
```

All fields are optional. `null` or omission means no limit.

| Field             | Meaning                                                                    |
| ----------------- | -------------------------------------------------------------------------- |
| `max_cost_usd`    | The spend cap for the run in US dollars, priced from measured token usage. |
| `tokens`          | The spend cap for the run in tokens, across all steps and attempts.        |
| `timeout_seconds` | The execution window, including preparation, dispatch waits, and retries.  |

Three more fields say what happens to a row that fails for good. Omission means the
default. For more information, see [Rows that fail](#rows-that-fail).

| Field             | Meaning                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `on_row_failure`  | `skip` (default) leaves a failed row out and publishes the rest. `stop` stops the run, as before.         |
| `max_failed_rows` | The most rows that may fail in one step: a count such as `20`, or a percentage such as `"10%"` (default). |
| `row_retry_runs`  | Incremental models: how many runs in a row a key may fail before it's given up, from 1 to 10. Default: 3. |

### How the caps work

A cap stops new work; it doesn't cut off work that's already running. Dogsled applies
a cap as follows:

1. Before each assignment starts, Dogsled compares what the run has spent so far with
   the cap.
1. Under the cap, the assignment starts.
1. At or over the cap, no new assignment starts. Assignments that are already running
   finish, and Dogsled saves their answers.
1. The run then stops with `Agentic state limit (spend_cap_reached)`. The message
   gives the amount spent, the cap, and how many assignments are done.

To continue, raise the cap and resume the run. The resumed run keeps all saved answers
and doesn't repeat them:

```bash
dogsled model run +pair_assessments --agent-executor ./executor.mjs \
  --agent-run-id RUN_ID --agent-resume --agent-max-cost 50
```

Replace `RUN_ID` with the ID of the run that stopped.

You can raise a cap in YAML or with `--agent-max-cost`, which overrides
`limits.max_cost_usd` for one invocation. Changing a cap doesn't count as a changed
definition.

**Overshoot.** A run can go over its cap by about the cost of the work that's running
when it reaches the cap, roughly `--agent-concurrency` times the cost of one
assignment.

**Up-front check.** Before the first model call of a run, Dogsled estimates the input
size of the first step at about four bytes per token. If that estimate alone is over
the cap, the run stops before any model call with `estimate_exceeds_cap`. The estimate
counts input only, so the real cost is higher.

**Unreported usage.** When a provider doesn't report usage for an attempt, Dogsled
charges that attempt's input estimate. An interrupted attempt keeps the estimate that
Dogsled charged when it started.

**Pricing.** `max_cost_usd` needs a known price for every model profile that the plan
uses. The CLI uses Dogsled's built-in price table. If a model has no price, the run
stops before any model call with `pricing_unknown`; use `tokens` as the cap for that
model instead. Library hosts supply prices through `AgenticHost.priceUsage`.

### Rows that fail

Each assignment, usually one input row, gets up to three attempts. Dogsled tries a
failed attempt again only when the executor marks the failure as retryable. A row fails
for good when its last attempt failed and either the failure isn't retryable or every
attempt is used. An attempt cut off by a crash counts as failed too, with the code
`interrupted`, when it was the row's last attempt.

With the default `on_row_failure: skip`, Dogsled leaves such a row out:

- The other rows carry on. Calls that are already running finish and are saved.
- The run completes and publishes the rows that succeeded. The failed row isn't
  published, and the target keeps the row's earlier output, if it has any. Dogsled
  doesn't delete it or replace it with nulls.
- The next run reads its input again, so it tries the row again.
- The run succeeds and prints a warning, for example:

  ```text
  Agentic model "pair_assessments": 3 of 412 rows failed and were not published
  (2 provider "bad_request" in step "assess", 1 timeout "deadline" in step "assess").
  Their earlier output is kept. They will be tried again on the next run.
  ```

  `dogsled model run --json` adds `failed_rows` to the model's execution result, with
  the count, the reasons, and the first 1,000 keys. Library hosts read the same summary
  from `failures` in the execution result. It holds keys, kinds, and codes, never
  provider text.

In a plan with several steps, a later step never reads part of a group. When a row
fails in one step, Dogsled drops each group of a later step that the row belongs to
and reports the group's other keys with the code `upstream_failed`. Dogsled finds the group from what any earlier step saw of the failed row, such as its input columns, however many steps back the row failed. When the grouping column comes only from the
earlier step's answer, such as a class that the first step assigns and the second step
summarizes, the failed row could belong to any group. Dogsled then drops every group of
that step for this run and reports their keys as `upstream_failed`. The step publishes
nothing, and its earlier output stays in the target.

Some failures still stop the whole run, because they mean that the run, not one row,
is broken:

- The executor reports an `auth` or `cancellation` failure, a `rate_limited` failure
  that outlasts the attempts, or a `source_access_denied` failure, which points at the
  step's configuration. A library host can name its own codes with
  `AgenticHost.isRunFailure`.
- The executor throws, the checkpoint store fails, the run loses ownership, or the run
  reaches its deadline or spend cap.
- Too many rows of one step fail. The run stops with `too_many_failed_rows` in these
  cases. The error's `detail` says which one:
  - `all_rows_failed`: every row of the step failed, however few rows it has.
  - `first_rows_failed`: the first five rows of the step to finish all failed, which
    points at a broken prompt or configuration.
  - `max_failed_rows`: at least five rows failed and more than `max_failed_rows` allows.

  Attempts cut off by a crash don't count toward these limits. A `max_failed_rows` that
  allows every row of the step, such as `"100%"`, turns all three off.

  The rows that finished are saved, and nothing is published. To continue, do one of
  the following:
  - Fix the cause, and then resume with `--agent-resume --agent-retry-failed`. The count
    starts again from the retry. Rows that failed before it get one more attempt when
    their failure wasn't retryable; rows that used all their attempts stay left out and
    are tried on the next run.
  - Set `limits.max_failed_rows` high enough, or to `"100%"`, and resume with
    `--agent-resume` to accept the failed rows.

**Incremental models.** The next run of a model with an incremental source reads only rows
past the cursor, so Dogsled saves the failed keys with the cursor, in the same write. The
next run reads the new rows and the rows of those keys, and calls the executor only for
them. A key that fails `row_retry_runs` runs in a row, 3 by default, is given up: later
runs don't ask for it, and the warning says how many keys were given up. A given-up key
comes back when its source row changes and its cursor moves past the last batch. A
carried key whose row is no longer in the source leaves the list, and the warning counts
it. A run stops with `too_many_failed_rows` before it publishes when the keys to carry
would be more than 1,000 or 96 KiB, or a key is too long to carry. Rows that failed
before don't count toward the failure limits when they fail again.

While keys are carried, the input query reads them in a second branch that looks at the
source rows at or before the cursor, so on BigQuery that branch is billed for those
partitions. Carried keys are read on every run while the cursor store holds some, also with
`on_row_failure: stop`; then a carried row that fails again stops the run, and the keys
stay saved. A host that can't read keys to retry while some are saved stops the run
before any model call, so the rows aren't lost.

Dogsled carries keys only when every materialization key is a string, integer, boolean
or date column, because those match the source exactly. On PostgreSQL, date keys aren't
carried either: the driver reads a date at local midnight, which is the day before in UTC
when the process runs east of UTC. Timestamp keys can lose
sub-millisecond precision or shift time zones on the way through a driver, and decimal
keys can lose digits. A model with such a key, a host that can't read keys to retry, or
a cursor store that can't save them, makes an incremental model stop on a failed row as
before. With `on_row_failure: skip` set explicitly, the run prints a warning that says
why. The built-in host and cursor stores support retry keys.

To keep the earlier behavior, where one failed row stops the run, set the following:

```yaml
limits:
  on_row_failure: stop
```

Library hosts can also pass `onRowFailure: 'stop'` to `executeAgenticRun`, which
overrides the model's setting. These settings can change between invocations of one
run, like the spend caps.

### Deprecated per-assignment limits

Dogsled still accepts `tokens_per_assignment`, `tool_calls_per_assignment`, and
`model_calls_per_assignment`, at the model or step level, but new runs ignore them. New
runs also ignore the CLI `--agent-tokens-per-assignment` option and the host
`tokensPerAssignment` option. Executors bound their own loops; the reference loop
executor stops after 16 turns. `dogsled model run` prints a warning that names each
ignored field. If a loop runs out of turns, the failure explains how to raise the
limit.

Runs that an earlier Dogsled version saved keep the per-attempt reservation rules that
they started with when you resume them.

## Output types and metadata

Each business column has a `name`, a `type`, and an explicit `nullable` value;
`description` is optional. Column names must be unique, ignoring case, and names that
start with `_dogsled_` are reserved. The supported types are `string`, `integer`,
`number`, `boolean`, `timestamp`, `date`, `array`, and `object`. Integers must be safe
JavaScript integers. Timestamps are ISO 8601 strings with an offset, and dates use
`YYYY-MM-DD`. Vector values, SQL expressions, and warehouse-specific type names aren't
part of the executor output contract.

Dogsled adds the following four columns to the published table:

| Column                | Meaning                                                                             |
| --------------------- | ----------------------------------------------------------------------------------- |
| `_dogsled_run_id`     | The run that produced this row. Dogsled sets it after it accepts the row.           |
| `_dogsled_evidence`   | Null, or a nonempty list of evidence observations.                                  |
| `_dogsled_confidence` | Null, or a number from 0 to 1. It isn't a calibrated probability.                   |
| `_dogsled_reason`     | Null, or an object with `summary`, `supporting_factors`, and `conflicting_factors`. |

The executor supplies the three nullable judgment fields, with an explicit null when
the value is unknown. It must not return `_dogsled_run_id`. Each evidence observation
has `source`, `reference`, a nullable `support_excerpt`, and `retrieved_at`. Sources
must refer to supplied input, permitted context, retained evidence, or declared tools.
Retrieval times come from actual observations. Shape validation doesn't prove that a
citation supports a claim. Dogsled doesn't invent evidence or average confidence
values.

Each prepared input, and the model's final output, can hold at most what the run's
state store holds:

- The row store on DuckDB, PostgreSQL, and Snowflake, which includes the DuckDB run
  files that the CLI uses by default: 10,000 rows and 16 MiB.
- Other stores: 1,000 rows and 1 MiB.

Each row, and each assignment and outcome that Dogsled sends to an executor, holds at
most 16,384 JSON values, 16 levels, and 1 MiB, and one assignment holds at most 1,000
rows. When a limit is exceeded, the error names the input, the limit, and the row.
Dogsled never truncates silently: split oversized work upstream, or use an incremental
input to process a large table in batches. The whole run checkpoint is limited to
128 MiB on the row store and 16 MiB elsewhere. For more information, see
[row store limits](../../../packages/model-spec/docs/agentic-state.md#row-store-limits)
and the [executor contract](../../../packages/model-spec/docs/agentic-contracts.md),
which has the exact wire format.

## Final checks

The supported model tests are `not_null`, `unique`, and `accepted_values`. The
supported expectations are `primary_key`, `non_null`, `unique`, `in_range`, `regex`,
`schema_contains`, `row_count_between`, and `accepted_values`. They gate publication
and run against the staged target, including retained rows. Dogsled rejects
warning-severity expectations, custom SQL tests, and `custom` and `expression`
expectations before any agent call. For required fields and database preflight
behavior, see
[publication checks](../../../packages/model-spec/docs/agentic-publication.md#checks-and-schema-policy).
