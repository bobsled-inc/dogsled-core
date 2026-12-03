# Warehouse materialization integration tests

These Vitest suites exercise `view`, `table`, and `incremental` merge materializations against real warehouses.

They are skipped unless `DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE` is set:

- `DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE=duckdb`
- `DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE=snowflake`
- `DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE=bigquery`
- `DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE=all`

When a warehouse is enabled, missing credentials are a hard failure inside the worker instead of a silent skip.

Snowflake env:

- `DOGSLED_MODEL_SPEC_SNOWFLAKE_ACCOUNT`
- `DOGSLED_MODEL_SPEC_SNOWFLAKE_USER`
- `DOGSLED_MODEL_SPEC_SNOWFLAKE_PAT`
- `DOGSLED_MODEL_SPEC_SNOWFLAKE_ROLE`
- `DOGSLED_MODEL_SPEC_SNOWFLAKE_WAREHOUSE`
- `DOGSLED_MODEL_SPEC_SNOWFLAKE_DATABASE`

BigQuery env:

- `DOGSLED_MODEL_SPEC_BIGQUERY_PROJECT`
- `DOGSLED_MODEL_SPEC_BIGQUERY_LOCATION` (optional, defaults to `US`)

BigQuery uses Application Default Credentials, so CI should configure `GOOGLE_APPLICATION_CREDENTIALS` through Workload Identity Federation before the tests run.

## Agentic store conformance

`postgres-store-conformance.test.ts` runs the store conformance suite on the PostgreSQL
warehouse store and on the row layout, using the settings below. `postgres-row-store.test.ts`
covers what is specific to that row store. The same suite runs on the file store, both DuckDB
stores and the Snowflake dialect on an emulator in every test run, in
`../agentic-store-conformance.test.ts`. A new store or dialect adds an adapter there.

The emulator proves the dialect's logic, not Snowflake's behavior. `cloud-row-store.test.ts` is
the proof: the conformance suite on a real account, including that concurrent first use gives one
owner, plus the assumptions the dialect makes about the clock and update results. Set the two
variables from [Warehouse checkpoints](#warehouse-checkpoints) with a Snowflake integration, then
from `packages/model-spec` run:

```sh
pnpm exec vitest run tests/integration/warehouse/cloud-row-store.test.ts
```

Each test creates its own schema, named after `DOGSLED_MODEL_SPEC_CHECKPOINT_SCHEMA` with a random
suffix, and drops only that one. The role therefore needs to create schemas in the database. With
another engine's integration the suite is skipped. It takes about 35 minutes, including a run at the
row store's limit.

Set `DOGSLED_MODEL_SPEC_GROUP_COMMIT=1` to run the same suite on a store with experimental
[group commit](../../../docs/agentic-group-commit.md) instead, including its own cases. The
PostgreSQL and emulator suites run both every time.

A host that opens Snowflake through its own runner factory should prove it here before it switches.
Set `DOGSLED_MODEL_SPEC_CHECKPOINT_RUNNERS` to the absolute path of an ES module that exports a
`CustomRunnerRegistry` as `customRunners`, and both this suite and the benchmark below connect
through it. The module runs as test code, so point it only at code you trust.

For BigQuery, impersonate a service account with job access to one project and
write permissions on one pre-created test dataset. Set these variables before
running either suite.

- Set `DOGSLED_MODEL_SPEC_BIGQUERY_CHECKPOINT=1` and `DOGSLED_MODEL_SPEC_BIGQUERY_GUARD=1`
  to enable the suites.
- Set `BIGQUERY_PROJECT_ID`, `BIGQUERY_DATASET`, and `BIGQUERY_LOCATION` to the test dataset's
  project, name, and location.
- Set both `BIGQUERY_IMPERSONATE_SERVICE_ACCOUNT` and
  `CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT` to the test service account's email.
  Set both `BIGQUERY_IMPERSONATED_ADC_FILE` and `GOOGLE_APPLICATION_CREDENTIALS` to the
  path of its impersonated ADC configuration.
- Set `DOGSLED_MODEL_SPEC_CHECKPOINT_INTEGRATION` to the path of a BigQuery integration
  YAML file with `adc` auth and the matching connection settings. Set
  `DOGSLED_MODEL_SPEC_CHECKPOINT_SCHEMA` to the dataset name.
- Set `DOGSLED_MODEL_SPEC_CHECKPOINT_RUNNERS` to the path of an ES module that exports a
  `customRunners` registry with a `bigquery` factory for `adc` auth. Have the factory
  use the impersonated credentials.

The suite checks the runner's identity, uses randomly prefixed tables in the test dataset,
and drops only those tables. It reports the expected legacy provider contention count
separately so you can distinguish it from capability skips. Run conformance and the benchmark
separately. To run the BigQuery warehouse conformance suite, use:

```sh
pnpm exec vitest run tests/integration/warehouse/bigquery-store-conformance.test.ts
```

Run `bigquery-append-store-conformance.test.ts` with the same settings to exercise
the streaming append store and group commit. The host runner for that suite
requires the `appendRows` capability. The retention test waits for the real streaming
buffer to clear before verifying deletion. Allow up to 100 minutes for this test.
For more information, see [DML statements on tables with a streaming buffer](https://docs.cloud.google.com/bigquery/docs/troubleshoot-queries#dml-statements-on-tables-with-a-streaming-buffer).

`row-store-contention.bench.test.ts` measures statements per assignment, latency per statement
and how header updates behave as runs are added. It runs with
`CHECKPOINT_BENCHMARK=1`, on PostgreSQL with the settings below, on Snowflake with the same two
variables, on the emulator with Snowflake's timing with `CHECKPOINT_BENCHMARK_EMULATOR=1`, or any
of them together. See the
[benchmark](../../../docs/checkpoint-transport-benchmark.md#row-store-header-tables) and
[group commit](../../../docs/agentic-group-commit.md#reproduce) for its settings.

For the BigQuery baseline, use the same guarded connection and set
`CHECKPOINT_BENCHMARK_STORE=warehouse` and `CHECKPOINT_BENCHMARK_GROUP_COMMIT=off`.
For the streaming store, set `CHECKPOINT_BENCHMARK_STORE=append` and
`CHECKPOINT_BENCHMARK_GROUP_COMMIT=on`.

`../agentic-row-limits.bench.test.ts` measures one run at the row store's limits, up to 10,000
assignments: checkpoint cost, setup, completion, resume and peak memory. It runs the same way, and
on Snowflake with `CHECKPOINT_BENCHMARK_STORES=snowflake-rows`. There it writes most of each run in
bulk and runs only its last assignments, because running every assignment would take hours: the four
sizes with `CHECKPOINT_BENCHMARK_PUBLICATION=1` took about 26 minutes. See the
[benchmark](../../../docs/checkpoint-transport-benchmark.md#row-store-at-10000-assignments).

## Agentic publication

The PostgreSQL suite uses `DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE=postgres`. Set
`DOGSLED_MODEL_SPEC_POSTGRES_HOST`, `DOGSLED_MODEL_SPEC_POSTGRES_DATABASE`, `DOGSLED_MODEL_SPEC_POSTGRES_USER`, and
`DOGSLED_MODEL_SPEC_POSTGRES_PASSWORD`. Set `DOGSLED_MODEL_SPEC_POSTGRES_PORT` if the port is not 5432.
Use a dedicated test database. Each test creates and drops a random schema.

The cloud suite tests Snowflake, BigQuery, or Databricks with the same lifecycle:
create a target, recover a committed receipt after local confirmation fails,
then remove one processed key without changing another key.

Set these variables before running the cloud suite:

- `DOGSLED_MODEL_SPEC_AGENTIC_PUBLICATION_INTEGRATION`: absolute path to an external integration YAML file.
- `DOGSLED_MODEL_SPEC_AGENTIC_PUBLICATION_SCHEMA`: existing dedicated test namespace. Use
  `database.schema` for Snowflake, `project.dataset` for BigQuery, or
  `catalog.schema` for Databricks.

The integration file uses the normal connection schema and environment secret
references. Keep credentials outside the repository. Databricks must have the
catalog commits and transaction capabilities required by the publisher.
The test creates a random target and its publication tables. Cleanup drops only
those exact tables; it does not drop the supplied namespace.

From `packages/model-spec`, run:

```sh
pnpm exec vitest run tests/integration/warehouse/cloud-agentic-publication.test.ts
```

Without either cloud variable, the test is skipped. Setting only one variable
fails the test. A skipped test does not prove that the warehouse supports the
publication contract. Configure the integration secrets and both variables in a
credentialed CI job to run this proof for each cloud database.

## Warehouse checkpoints

Run the PostgreSQL checkpoint suite with the same `DOGSLED_MODEL_SPEC_POSTGRES_*` variables and
`DOGSLED_MODEL_SPEC_INTEGRATION_WAREHOUSE=postgres`. It creates and drops random test schemas.

For Snowflake, BigQuery, or Databricks, set:

- `DOGSLED_MODEL_SPEC_CHECKPOINT_INTEGRATION`: external integration YAML path.
- `DOGSLED_MODEL_SPEC_CHECKPOINT_SCHEMA`: dedicated schema name inside the integration's database or catalog.

Then run `cloud-checkpoint-store.test.ts`. For BigQuery, also use the guarded settings
in [Agentic store conformance](#agentic-store-conformance). The test creates and drops only the exact
run tables for a random test execution. It does not drop the configured schema.
Both settings are required when either is present. Keep credentials outside the
repository. This test checks checkpoint durability and ownership with a fake
executor. It does not call an LLM.
