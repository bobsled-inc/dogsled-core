# Profile a table

In this quickstart, you use `dogsled model profile` to scan a warehouse table, read the
confidence-scored report, and turn a cleaning suggestion into a model column. Profile a
table before you write models, cleaning rules, or entity graph configuration.

The profiler is read-only. It runs two SQL queries through the active integration, or
through a custom runner:

1. `SELECT COUNT(*) AS row_count FROM TABLE`
1. `SELECT * FROM TABLE LIMIT SAMPLE_SIZE`

It then reports column inferences, key candidates, anomalies, and cleaning suggestions.
The sample is the first rows that the warehouse returns, not a random sample.

## Before you begin

You need a Dogsled project with an `integrations/` file for a warehouse that can run
SQL, and a source for the table that you want to profile. The examples continue the
`shop` project from [Get started](../../../docs/getting-started.md), which uses a DuckDB
integration named `warehouse` and has a `raw` schema after the load step. If you have no
warehouse, you can profile with a custom runner. For more information, see
[Test with a custom runner](#test-with-a-custom-runner).

## Create a sample table

To create a table that has messy values, and to declare it as a source, follow these
steps:

1. Create the table `raw.customers` in the DuckDB database:

   ```bash
   dogsled query "CREATE OR REPLACE TABLE raw.customers AS SELECT * FROM (VALUES
     (1, 'Acme Inc.', 'Owner@Example.com ', 'ca'),
     (2, 'Example LLC', 'ops@example.com', 'NY'),
     (3, 'Test Corporation', 'sales@example.com', 'tx'),
     (4, 'Globex Ltd.', 'info@example.com', 'WA'))
     AS t(customer_id, company_name, email, state)" --db-path .dogsled/dogsled.duckdb
   ```

1. Create `sources/customers.yml`:

   ```yaml
   spec_version: '0.2'
   type: source
   name: customers
   source_type: warehouse_table
   connection: warehouse
   table: raw.customers
   schema:
     columns:
       - { name: customer_id, type: INTEGER, primary_key: true }
       - { name: company_name, type: VARCHAR }
       - { name: email, type: VARCHAR }
       - { name: state, type: VARCHAR }
   ```

1. Validate the project:

   ```bash
   dogsled model validate --integration warehouse
   ```

   Fix any validation errors before you profile. The profiler resolves source and model
   references only when the project loads without errors.

## Profile a source table

To profile a source, pass its source reference, which has the form
`INTEGRATION.SOURCE_NAME`:

```bash
dogsled model profile warehouse.customers --integration warehouse
```

The output is similar to the following:

```text
ℹ Profiled raw.customers (4 row(s), 4 sampled).
table: raw.customers
rowCount: 4
sampleSize: 4
columns:
  - name: customer_id
    dataType: INTEGER
    nullRate: 0
...
```

The command accepts the following options:

- `--sample-size ROWS`: the number of rows to sample. The default is `500`, and the
  maximum is `100000`.
- `--confidence-min NUMBER`: keeps only the inferences, key candidates, and cleaning
  suggestions that have at least this confidence. The scan doesn't change.
- `--json`: prints one machine-readable JSON line instead of YAML. Dogsled also prints
  JSON when standard output isn't a terminal, when `CI` is `1` or `true`, or when
  `DOGSLED_OUTPUT_FORMAT` is `json`.

## Profile a model

To profile the output of a model, pass the model name. The model must already exist in
the warehouse, so run `dogsled model run` first:

```bash
dogsled model profile customer_revenue --integration warehouse --json
```

When a model column declares `references`, the profiler samples the referenced model and
passes those values to foreign key inference. For example, a model named `fct_orders`
can declare the following column:

```yaml
columns:
  - name: CUSTOMER_ID
    expr: stg_orders.CUSTOMER_ID
    references: stg_customers.CUSTOMER_ID
```

Profiling `fct_orders` can then report a foreign key candidate from `CUSTOMER_ID` to
`stg_customers.CUSTOMER_ID` with a sampled `hitRate`.

## Get cleaning suggestions

To get only the cleaning suggestions, run `profile suggest cleaning`:

```bash
dogsled model profile suggest cleaning warehouse.customers --integration warehouse \
  --confidence-min 0.9
```

The output is similar to the following:

```text
ℹ Profiled raw.customers (4 row(s), 4 sampled).
table: raw.customers
suggestions:
  - column: company_name
    transforms:
      - normalize_company
    model_expr: normalize_company(company_name)
    confidence: 0.95
    evidence:
      sampleSize: 4
      examples:
        - Acme Inc.
        - Example LLC
        - Test Corporation
        - Globex Ltd.
      legalSuffixRate: 1
      casingChangedRate: 1
    rationale: Remove legal suffix and normalize company names
...
```

Suggestions are proposals. They don't rewrite data or apply a cleaning spec. For entity
graph onboarding, get the suggestions before you draft the resolution fields, so that you
see the cleaning candidates early.

To use a suggestion in a model, copy its `model_expr` into a column of the model:

```yaml
columns:
  - name: company_name_clean
    expr: normalize_company(company_name)
```

To use it in an entity graph `standardize` rule, copy the `transforms` list:

```yaml
standardize:
  - field: company_name
    transforms: [normalize_company]
```

> [!NOTE]
> The profiler can suggest `parse_dates`, `parse_date_us`, and `parse_date_eu`. Those
> names aren't valid in `standardize.transforms`. Parse dates in a model instead, with
> `parse_date(column, 'iso8601')`, `parse_date(column, 'us')`, or
> `parse_date(column, 'eu')`.

## Test with a custom runner

For demos and tests, pass a runner module with `--runner`. The module must export a `run`
function, because every runner module needs one, and a `query` function that the
profiler calls. The following module returns three fixed rows:

```js
// profile-runner.mjs
export async function run() {}

export async function query(sql) {
  if (/COUNT\(\*\)/i.test(sql)) return [{ row_count: 3 }];
  return [
    { ID: 1, NAME: 'Acme Inc.', EMAIL: 'OWNER@EXAMPLE.COM ' },
    { ID: 2, NAME: 'Example LLC', EMAIL: 'ops@example.com' },
    { ID: 3, NAME: 'Test Corporation', EMAIL: 'bad-email' },
  ];
}
```

To profile a source with the module, run the following command:

```bash
dogsled model profile raw_customers --runner ./profile-runner.mjs --integration warehouse --json
```

The report includes `normalize_company` for `NAME` and `trim` for `EMAIL`.

## Read the report

The report has the following top-level fields:

- `table`: the table that was sampled.
- `rowCount`: the exact row count that the runner returned.
- `sampleSize`: the number of rows that the runner returned for the sample.
- `columns`: the per-column summaries and inferences.
- `pkCandidates`: the possible primary keys.
- `fkCandidates`: the possible foreign keys.
- `cleaningSuggestions`: the cleaning proposals.

Each inference has the following fields:

- `kind`: the inferred type, format, or semantic role.
- `confidence`: a number from `0` to `1`.
- `evidence`: sample counts, match rates, examples, and the signals that explain the
  result.

Each entry in `cleaningSuggestions` has this shape:

```json
{
  "column": "NAME",
  "transforms": ["normalize_company"],
  "model_expr": "normalize_company(NAME)",
  "confidence": 0.95,
  "evidence": {
    "sampleSize": 3,
    "examples": ["Acme Inc.", "Example LLC", "Test Corporation"],
    "legalSuffixRate": 1,
    "casingChangedRate": 1
  },
  "rationale": "Remove legal suffix and normalize company names"
}
```

`model_expr` is a Model Spec column expression that you can paste into a model. For the
columns that each suggestion checks, and the confidence formula, see the
[profiler user guide](profiler-user-guide.md#cleaning-suggestions).

## What's next

- [Profiler user guide](profiler-user-guide.md): the options, the output shapes, the
  detection rules, and the limits.
- [model-profiler Built-in Skill](../../../.agents/skills/model-profiler/SKILL.md): the
  same workflow for coding agents.
- [Trace model lineage](lineage-quickstart.md): see where each column comes from.
