# Agentic model with a test executor

This example runs an agentic model over 20 fictional assignments with a deterministic
test executor, stops the process partway through, and resumes the run. It needs no
credentials and makes no AI provider requests.

## What the example shows

- An agentic model, `pair_assessments`, that reads a prepared SQL model and writes one
  row for each assignment.
- An executor module, `mock-executor.mjs`, built from Dogsled's public
  `ai/test-stubs` export: `mockStructuredOk` and `AlwaysOkBudgetLedger`. It still
  reserves and settles the run's real token budget and validates the real assignment
  and outcome contracts.
- A crash before assignment 11 returns, and a resumed run that reuses the first 10
  accepted results from the saved checkpoint.
- Output rows with evidence, confidence, and the run ID.

The `review` model profile in `dogsled.yml` uses a synthetic placeholder key only to
exercise the CLI configuration.

## Before you begin

- Install Node.js 24 or later.
- Copy this folder to a new folder, and install Dogsled there with
  `npm install @bobsled-inc/dogsled`. The executor imports Dogsled's public modules,
  so it needs a local installation.

The commands in this README use `dogsled`. If you installed Dogsled only in the
project folder, run them as `npx dogsled`.

## Run the example

In a source checkout, `pnpm e2e:agentic-mock` runs the same steps in a temporary
folder. It injects the crash and checks the accepted-call counts, the saved rows, and
both metadata stores.

To run the steps yourself, run the following commands in the copied folder:

```bash
dogsled query "CREATE TABLE pairs AS SELECT 'pair-' || lpad(CAST(i AS VARCHAR), 3, '0') AS pair_id, 'Fictional evidence only' AS evidence FROM range(1,21) AS t(i)" --db-path data.duckdb
export SHOWCASE_MODEL_KEY=synthetic-test-model-key
SHOWCASE_CRASH=1 dogsled model run +pair_assessments --integration local --agent-executor ./mock-executor.mjs --agent-run-id showcase-resume --agent-tokens-per-assignment 8192 --json
dogsled model run +pair_assessments --integration local --agent-executor ./mock-executor.mjs --agent-run-id showcase-resume --agent-tokens-per-assignment 8192 --agent-resume --json
dogsled query "SELECT COUNT(*) AS assignments FROM pair_assessments" --db-path data.duckdb
```

These commands do the following:

1. Create a `pairs` table with 20 fictional rows.
1. Set the synthetic key that the `review` profile reads.
1. Run `pair_assessments` and the models that it depends on. The `+` before the model
   name selects its upstream models too. With `SHOWCASE_CRASH=1`, the executor stops
   the process before assignment 11 returns, so this command exits with an error
   after 10 accepted results.
1. Resume the same run ID with `--agent-resume`. Dogsled reuses the 10 saved results
   and runs the other 10 assignments.
1. Count the output rows. The table has 20 rows with 20 distinct pair IDs. The
   executor logs each call in `calls.jsonl`; a second resume adds no calls.

## Where Dogsled saves the run

By default, Dogsled saves each agentic run's progress in a local DuckDB checkpoint
file under `.dogsled/model-spec/`. To keep checkpoints in a warehouse instead,
configure `checkpoint_store` in `model-spec.yml`. The DuckDB publication adapter
keeps its own metadata in the `_dogsled_agentic_publication` schema of `data.duckdb`.

## Limitations

- The `@bobsled-inc/dogsled/ai/test-stubs` export is unstable and meant only for
  tests. Use it for deterministic examples and tests, not as a production model API.
- The `--agent-tokens-per-assignment` option is deprecated, and new runs ignore it.
  The commands keep it to match the automated check.

## What's next

- [Agentic models](../../docs/guides/agentic-models.md): write and run agentic models.
- [Assess synthetic pairs with an AI model](../agentic-pairs/): use a real provider
  executor and a loop executor.
- [Agentic model operations](../../docs/reference/advanced/agentic-model-operations.md):
  checkpoints, publication, retention, and troubleshooting.
