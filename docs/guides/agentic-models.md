# Agentic models

An agentic model (`model_kind: agentic`) sends prepared rows to an AI executor and
stores the typed results as a table. This guide shows how to define an agentic model,
run it, and resume a run that stopped.

Use an agentic model to assess, classify, or research records, such as deciding
whether two customer records describe the same company. Dogsled splits the input into
assignments, checks every returned row against the columns that you declare, saves
progress so that a run can resume, and publishes the results. A downstream SQL model
then applies your business rules. A result is advice: Dogsled never turns a confidence
score into an action, such as merging records. Keep that decision in a later model or
in your application.

## Before you begin

Install Dogsled locally in a project folder, not globally. The executor modules in
the examples import `@bobsled-inc/dogsled`, and Node.js doesn't resolve that import
from a global installation.

## Define the model

The following model from the [agentic-mock example](../../examples/agentic-mock/)
reads prepared pairs and returns one assessment for each pair:

```yaml
spec_version: '0.2'
type: model
model_kind: agentic
name: pair_assessments
description: Deterministic fictional findings using a test AI model.
grain: [pair_id]
sources:
  pairs:
    ref: prepared_pairs
llm:
  profile: review
limits:
  tokens: 100000
  timeout_seconds: 180
plan:
  steps:
    - id: assess
      source:
        ref: pairs
      map:
        over: pairs
        group_by: [pair_id]
      execution:
        mode: llm_call
      instructions: Return one deterministic finding using only fictional prepared evidence.
      columns:
        - { name: pair_id, type: string, nullable: false }
        - { name: assessment, type: string, nullable: false }
output:
  from: assess
materialization:
  type: table
  strategy: replace_processed_keys
  keys: [pair_id]
```

The model's fields work as follows:

- `sources` names the SQL models or sources that feed the model. Prepare and filter
  the input in ordinary SQL models first.
- `llm.profile` names a model role in `dogsled.yml`. For more information, see
  [Declare model roles](embeddings-and-ai.md#declare-model-roles).
- `plan.steps` run in order. `map.group_by` sets how Dogsled groups rows into
  assignments: here, one assignment for each pair. `execution.mode` is `llm_call` for
  one structured answer, or `agent_loop` for an executor that reads more context and
  makes several calls.
- `columns` is the contract: Dogsled rejects rows that don't match it.
- `output.from` names the step that Dogsled publishes. Each published row also has
  the `_dogsled_evidence`, `_dogsled_confidence`, `_dogsled_reason`, and
  `_dogsled_run_id` columns.
- `limits` caps what a run can spend (`max_cost_usd` or `tokens`) and how long it can
  take (`timeout_seconds`). At a cap, Dogsled stops starting new work, keeps every
  answer that it already paid for, and tells you how to continue.
- A row that fails for good, after its attempts, is left out, and the rest of the run
  completes and publishes. The row keeps its earlier output, and the next run tries it
  again. The run prints a warning such as `1 of 20 rows failed and was not published`.
  To stop the whole run on a failed row instead, set `limits.on_row_failure: stop`. For
  details, see
  [Rows that fail](../reference/advanced/agentic-model-reference.md#rows-that-fail).

For every field, see the
[agentic model YAML reference](../reference/advanced/agentic-model-reference.md).

## Executors

Dogsled doesn't call a model provider itself. An AI executor does: a module that
receives one assignment at a time, calls a model, and returns rows. An AI executor
isn't a coding agent. A coding agent, such as Claude Code or Codex, edits the files in
your project. An AI executor runs inside `dogsled model run` and processes the rows of
an agentic model. For more information about coding agents, see
[Project guide and skills](project-skills.md).

Dogsled runs one of the following executors, which you choose with `--agent-executor`:

- A local executor is a JavaScript module that exports `executeAgent(request)`. It
  receives one assignment, calls the model, and returns rows. To use one, pass
  `--agent-executor ./executor.mjs`. The module runs with the full access of your
  process, and Dogsled doesn't sandbox it.
- `--agent-executor typesafe` uses the built-in executor for TypeSafe's Jev
  classification model, for models that pick one fixed choice for each row. It needs
  a model role with `provider: typesafe`. For more information, see
  [Classify rows with Jev](../../packages/model-spec/docs/jev-classification.md).

The [agentic-pairs example](../../examples/agentic-pairs/) contains a reference
executor that calls the model role's provider through `@bobsled-inc/dogsled/ai`, and a
loop executor for `agent_loop` steps.

## Run and resume

To try the full cycle without an AI provider, use the deterministic test executor from
the agentic-mock example. When `SHOWCASE_CRASH=1` is set, the executor stops the
process on purpose after ten assignments, so that you can resume the run.

To run and resume the example, follow these steps:

1. Copy the `examples/agentic-mock` folder from the repository into the folder where
   you installed Dogsled, and change to the copied folder.

1. Create the input table, and set the placeholder key that the example's model role
   reads:

   ```bash
   dogsled query "CREATE TABLE pairs AS SELECT 'pair-' || lpad(CAST(i AS VARCHAR), 3, '0') AS pair_id, 'Fictional evidence only' AS evidence FROM range(1,21) AS t(i)" \
     --db-path data.duckdb
   export SHOWCASE_MODEL_KEY=synthetic-test-model-key
   ```

1. Start a run that stops after ten assignments:

   ```bash
   SHOWCASE_CRASH=1 dogsled model run +pair_assessments --integration local \
     --agent-executor ./mock-executor.mjs --agent-run-id first-run \
     || echo "stopped with exit code $?"
   ```

   The `+` before the model name also builds the models that it depends on. The output
   is similar to the following:

   ```text
   Agentic run ID: first-run
   ...
   stopped with exit code 137
   ```

1. Resume the same run, and count the published rows. Dogsled reuses the ten accepted
   results and sends only the other ten assignments:

   ```bash
   dogsled model run +pair_assessments --integration local \
     --agent-executor ./mock-executor.mjs --agent-run-id first-run --agent-resume
   dogsled query "SELECT COUNT(*) AS assignments FROM pair_assessments" --db-path data.duckdb
   ```

   The output is similar to the following:

   ```text
   ...
   ✓ Executed 2 model operation(s).
   assignments
   20
   ```

`dogsled model run` also takes the following flags for agentic models:

- `--agent-concurrency`: the number of assignments that run at a time, from 1 to 64.
  The default is 1.
- `--agent-min-dispatch-interval-ms`: a delay between the starts of assignments, from
  0 to 60000 milliseconds.
- `--agent-max-cost`: a cost cap, in US dollars, for this invocation of the command,
  which overrides `limits.max_cost_usd`. The cap counts everything that the run has
  spent, including earlier invocations. A resumed run uses `limits.max_cost_usd`
  unless you pass the flag again.
- `--agent-allow-billable-source`: allows paid queries for a source. Repeat the flag
  for each source.
- `--agent-retry-failed`: with `--agent-resume`, retries the assignments that the run
  saved as not retryable.
- `--dry-run`: prints the plan without calling the executor. It still needs
  `--agent-executor`.

By default, Dogsled keeps the progress of each run in local checkpoint files under
`.dogsled/model-spec/`, so keep that folder on persistent storage. To share progress
between machines, set `checkpoint_store` in `model-spec.yml` to keep checkpoints in
PostgreSQL, Snowflake, BigQuery, or Databricks tables. For more information, see
[Operate agentic models](../reference/advanced/agentic-model-operations.md).

## Use a real provider

To use a real model, point `llm.profile` at a model role that names a real provider
and key, and pass your executor to `dogsled model run`. To check the role before a
run, use `dogsled doctor` and `dogsled ai test`. For more information, see
[Check a role](embeddings-and-ai.md#check-a-role).

> [!CAUTION]
> A run sends the prepared rows to the provider that the model role names, and the
> provider can charge for each call. Set `limits` before the first run.

## What's next

- [Agentic model YAML reference](../reference/advanced/agentic-model-reference.md):
  every field of an agentic model.
- [Operate agentic models](../reference/advanced/agentic-model-operations.md):
  checkpoints, publication, and recovery.
- [Embeddings and AI providers](embeddings-and-ai.md): declare and check model roles.
