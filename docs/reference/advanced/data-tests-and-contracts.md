# Data tests and contracts

This page describes the data quality contracts that Dogsled checks: field metadata,
semantic checks, model tests, model expectations, cleaning functions, and the entity
graph metadata catalog. It's for engineers who add quality gates to a pipeline, or who
move assertions from another ETL tool to Dogsled.

For a short introduction to tests and expectations, see
[Build models](../../guides/build-models.md).

## Contract layers

Each layer has its own file, command, and purpose, as the following table shows:

| Layer                         | Where you write it                                                                    | How Dogsled checks or runs it                                                                       | What it protects                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Field metadata contract       | Resource `output` fields, source and model columns, entity graph `semantic_overrides` | Schema parsing and semantic checks                                                                  | Shared names, types, descriptions, semantic roles, PII, ownership, and quality notes |
| Extractor semantic metadata   | Resource YAML                                                                         | `dogsled extract validate --semantic-check` or `--semantic-check=strict`                            | Source fields are understandable before the extractor emits protocol records         |
| Model semantic metadata       | Model and source YAML                                                                 | `dogsled model validate --semantic-check` or `--semantic-check=strict`                              | Model columns keep source semantics, or change them on purpose                       |
| Model tests                   | Model `tests` blocks and column constraints                                           | `dogsled model test --integration INTEGRATION`                                                      | SQL checks that return failing rows                                                  |
| Model expectations            | Model `expect` blocks                                                                 | `dogsled model expect run --integration INTEGRATION`, optionally with `--runner ./runner.js --json` | Compiled or executed queries with pass, warn, and fail statuses                      |
| Entity graph metadata catalog | Resolution specs, inherited model metadata, and `semantic_overrides`                  | Entity graph compilation and dialect-aware SQL                                                      | Identity tables carry machine-readable semantic context                              |

Replace `INTEGRATION` with the name of the model integration.

To move an ETL project to Dogsled, keep each old quality gate first, and then map it to
the closest Dogsled layer. A dbt `not_null` or `unique` test usually maps to model
`tests` or `expect`. A row-count threshold maps to `expect: { kind: row_count_between }`.
A schema assertion maps to `schema_contains`. A cleaning transform maps to a model
column expression that uses the built-in cleaning functions. For more information, see
[Cleaning with models](#cleaning-with-models).

## Field metadata contract

Field metadata is the shared vocabulary that protocol messages, resources, models, and
the entity graph carry. `FieldMetadataSchema` in the `@bobsled-inc/protocol` workspace
package defines it.

Every field has the following required properties:

| Field  | Meaning                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| `name` | The field or column name. Resource output fields and model columns take it from the YAML key or column entry. |
| `type` | The canonical type: `string`, `integer`, `number`, `boolean`, `timestamp`, `date`, `array`, or `object`.      |

A field can also have the following optional properties:

| Field                 | Meaning                                                                                                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description`         | A definition of the field for people and coding agents. Semantic checks expect it.                                                                                                                                |
| `semantic_role`       | The canonical role: `entity_id`, `measure`, `event_timestamp`, `extraction_timestamp`, `time_dimension`, `categorical`, `identifier`, `name`, `address`, `email`, `phone`, `url`, `currency`, `count`, or `rate`. |
| `tags`                | Free-form tags.                                                                                                                                                                                                   |
| `unit`                | The unit for measures, counts, rates, currency, or durations.                                                                                                                                                     |
| `format`              | The expected format, such as an external ID pattern or a timestamp format.                                                                                                                                        |
| `pii`                 | Whether the field contains personally identifiable information.                                                                                                                                                   |
| `enum_values`         | Known categorical values.                                                                                                                                                                                         |
| `examples`            | Representative example values.                                                                                                                                                                                    |
| `references`          | A pointer, for people, to a source system, table, or business definition.                                                                                                                                         |
| `business_rule`       | Business logic that defines or constrains the field.                                                                                                                                                              |
| `quality_notes`       | Known data quality caveats.                                                                                                                                                                                       |
| `owner`               | The owning team or role.                                                                                                                                                                                          |
| `deprecated`          | Whether new work should avoid the field.                                                                                                                                                                          |
| `embedding_candidate` | Whether the field is a good candidate for a vector embedding.                                                                                                                                                     |
| `embedded_from`       | For an embedding column, the source `column`, the `provider` and `model` that produced the embedding, and an optional `distance_metric`.                                                                          |

Entity graph semantic overrides can't change `name` or `type`; they can only refine
the optional properties. Source and model contracts stay stable, and an entity can
still have its own descriptions, roles, owners, or quality notes.

## Semantic checks

Semantic checks look for missing and divergent metadata. They don't query data.

To check the metadata of an integration's resources, run `dogsled extract validate`
with `--semantic-check`:

```bash
dogsled extract validate INTEGRATION --semantic-check
dogsled extract validate INTEGRATION --semantic-check=strict --format json
```

Replace `INTEGRATION` with the name of the integration.

The extractor checks every resource `output` field. It warns when `description` or
`semantic_role` is missing, and a `semantic_role` warning names an inferred candidate
when Dogsled can infer one from the field's name and type. In strict mode, these
findings fail validation with exit code `2`.

To check the metadata of models, run `dogsled model validate` with `--semantic-check`:

```bash
dogsled model validate --integration INTEGRATION --semantic-check
dogsled model validate --integration INTEGRATION --semantic-check=strict
```

Replace `INTEGRATION` with the name of the model integration.

The model check covers the columns of each model and of its driving source, the
`source.ref`. It reports missing descriptions, missing semantic roles, and divergence:
a model column that selects a source column directly but has a different description
or semantic role. Without `strict`, the findings are warnings; with `strict`, they're
validation errors.

Use strict mode in CI and before a cutover. Use the default warning mode during early
profiling, while the metadata is still incomplete.

## Model tests

A model's `tests` block, and its column constraints, generate SQL that returns failing
rows: a test passes when its query returns no rows. `dogsled model test` prints the
SQL and doesn't run it, so run the SQL with your own runner or orchestrator:

```bash
dogsled model test --integration duckdb
dogsled model test stg_orders --integration duckdb
```

The following test types are available:

| Type              | Required fields    | Generated behavior                                                     |
| ----------------- | ------------------ | ---------------------------------------------------------------------- |
| `not_null`        | `column`           | Returns rows where the column is null.                                 |
| `unique`          | `column`           | Returns duplicate column values with counts greater than one.          |
| `accepted_values` | `column`, `values` | Returns rows where the column is outside the accepted set.             |
| `custom`          | `sql`              | Your SQL, with `{name}` replaced by the dialect-qualified model table. |

Column constraints also generate tests: `primary_key: true` generates `not_null` and
`unique`, and `not_null: true` generates `not_null`. The following excerpt from a model
file declares a key column and two tests:

```yaml
columns:
  - name: order_id
    expr: order_id
    type: string
    primary_key: true
    description: Stable source order ID.
    semantic_role: entity_id

tests:
  - type: accepted_values
    column: status
    values: [pending, shipped, delivered]
  - type: custom
    sql: 'SELECT * FROM {name} WHERE amount < 0'
```

Use `tests` when another runner, a warehouse worksheet, or an external orchestrator
runs the SQL.

## Model expectations

Each expectation compiles to a query that returns one row with a `violation_count`
column. With a runner module, `dogsled model expect run` also runs the queries and
reports a status for each expectation. That makes expectations the right choice for
quality gates that pass, warn, or fail.

To compile the queries without running them, leave out `--runner`:

```bash
dogsled model expect run --integration duckdb
dogsled model expect run --integration duckdb --model stg_customers
```

To run the queries, pass a runner module:

```bash
dogsled model expect run --integration duckdb --runner ./runner.js --json
```

The runner module exports a `query` function:

```js
export async function query(sql) {
  // Return an array of rows. The first row must expose violation_count.
  return [{ violation_count: 0 }];
}
```

Each expectation that runs gets one of the following statuses:

| Status   | Meaning                                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `passed` | The query ran, and `violation_count` was `0`.                                                                                                        |
| `warned` | The query ran, `violation_count` wasn't `0`, and the expectation sets `severity: warn`. The command still reports `ok: true`.                        |
| `failed` | The query failed, didn't return `violation_count`, or returned violations for an expectation with `error` severity. The command exits with code `2`. |

The default severity is `error`. Set `severity: warn` only for soft thresholds that
must be visible but must not stop a pipeline.

The following expectation kinds are available. Every kind also accepts an optional
`description` and `severity`.

| Kind                | Required fields                     | Notes                                                                                                                                                    |
| ------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `primary_key`       | `columns`                           | Counts nulls in any key column and duplicate key rows.                                                                                                   |
| `non_null`          | `column`                            | Counts null values.                                                                                                                                      |
| `unique`            | `columns`                           | Counts duplicate values.                                                                                                                                 |
| `in_range`          | `column`, and `min`, `max`, or both | Counts values less than `min` or greater than `max`.                                                                                                     |
| `regex`             | `column`, `pattern`                 | Counts non-null values that don't match, with the regex SQL of each dialect: Snowflake, BigQuery, PostgreSQL, DuckDB, Databricks, ClickHouse, and MySQL. |
| `schema_contains`   | `columns`                           | Checked at compile time against the model's resolved output columns, including inherited, excluded, projected, and derived columns.                      |
| `row_count_between` | `min`, `max`, or both               | Returns `1` when the table's row count is outside the range, and `0` otherwise.                                                                          |
| `accepted_values`   | `column`, `values`                  | Counts non-null values outside the accepted set.                                                                                                         |
| `expression`        | `expression`                        | Counts rows where `NOT (EXPRESSION)` is true. Schema validation rejects dangerous SQL constructs.                                                        |
| `custom`            | `sql`                               | The SQL must select a column named `violation_count`. `{model}` expands to the dialect-qualified model table.                                            |

The following `expect` block uses several kinds:

```yaml
expect:
  - kind: primary_key
    columns: [customer_id]
  - kind: non_null
    column: email
  - kind: regex
    column: email
    pattern: '^[^@]+@[^@]+\.[^@]+$'
    severity: warn
  - kind: row_count_between
    min: 1
  - kind: schema_contains
    columns: [customer_id, email, status]
  - kind: custom
    sql: |
      SELECT COUNT(*) AS violation_count
      FROM {model}
      WHERE lifetime_value < 0
```

With `--json`, the output has `command`, `ok`, `executed`, `warnings`, `skipped`, and
an `expectations` list with one entry for each expectation. Each entry has `handle`,
`dialect`, `model_name`, `kind`, `target`, `severity`, `executed`, `status`,
`violation_count`, `sql`, and `error` when there is one.

## Cleaning with models

To clean messy source data, write a staging model whose column expressions use the
built-in cleaning functions. The following model cleans raw customer records:

```yaml
spec_version: '0.2'
name: stg_customers
type: model
description: Staged and cleaned customer records.
grain: customer_id
source:
  ref: shopify.raw_customers
  # rename raw column names using column expr
columns:
  - name: customer_id
    expr: Customer_ID
  - name: email
    expr: 'normalize_email(Email)'
  - name: company_name
    expr: 'normalize_company(Name)'
  - name: created_at
    expr: "parse_date(created_at_raw, 'iso8601')"
  - name: email_domain
    expr: 'extract_email_domain(normalize_email(Email))'
where: 'lower(trim(Email)) is not null'
dedupe:
  keys: [customer_id]
  strategy: keep_first
  order_by:
    - column: created_at
      direction: desc
materialization:
  type: table
```

You can use the following functions in a column `expr`:

| Function                           | Effect                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `collapse_whitespace(col)`         | Collapse runs of whitespace into one space.                                                                                  |
| `nullif_empty(col)`                | Trim, and convert empty strings to `NULL`.                                                                                   |
| `normalize_email(col)`             | Lowercase and trim email addresses.                                                                                          |
| `normalize_email_uid2(col)`        | Normalize email addresses with UID2-compatible handling of Gmail dots and plus tags.                                         |
| `extract_email_domain(col)`        | Extract the domain from an email address.                                                                                    |
| `strip_email_subaddress(col)`      | Remove plus addressing from the user name of an email address.                                                               |
| `strip_accents(col)`               | Remove common accents and diacritical marks.                                                                                 |
| `strip_legal_suffixes(col)`        | Remove a legal suffix, such as Inc., LLC, Ltd., Corp., Co., Incorporated, or Limited, from the end of a string.              |
| `strip_trading_as(col)`            | Remove d/b/a, dba, trading as, and t/a aliases.                                                                              |
| `normalize_company(col)`           | Trim, remove legal suffixes, lowercase, and collapse whitespace.                                                             |
| `strip_www(col)`                   | Remove `http://`, `https://`, and `www.` prefixes.                                                                           |
| `extract_domain(col)`              | Extract the host from a URL by removing the protocol, `www.`, path, query, and fragment.                                     |
| `digits_only(col)`                 | Keep only the digits `0` through `9`.                                                                                        |
| `strip_country_code(col)`          | Remove a leading US or Canada `1` from an 11-digit phone string.                                                             |
| `strip_phone_extension(col)`       | Remove phone extension suffixes, such as `ext 123`, `extension 123`, and `x123`.                                             |
| `normalize_phone(col)`             | Apply `digits_only` and `strip_country_code`.                                                                                |
| `normalize_state(col)`             | Convert US state names and abbreviations to two-letter codes.                                                                |
| `expand_street_abbreviations(col)` | Convert USPS street suffixes, unit designators, and directions to their short forms.                                         |
| `normalize_street(col)`            | Lowercase, remove punctuation, collapse whitespace, and convert USPS street address words to their standard forms.           |
| `normalize_postal(col)`            | Trim, uppercase, and compact postal codes, and reduce US ZIP+4 codes to five digits.                                         |
| `remove_punctuation(col)`          | Remove punctuation, and keep letters, digits, and spaces.                                                                    |
| `fingerprint(col)`                 | Build an OpenRefine-style clustering key by cleaning, splitting into words, sorting, and removing duplicate words.           |
| `parse_number(col)`                | Parse formatted numbers such as `$1,234.56`.                                                                                 |
| `parse_date(col, 'format')`        | Parse dates and timestamps. The format is `iso8601`, `timestamp`, `date`, `unix_seconds`, `unix_millis`, `us`, or `eu`.      |
| `sha256(col)`                      | Hash a value with SHA-256, and return a lowercase hexadecimal digest.                                                        |
| `hmac_sha256(col)`                 | A keyed match hash that needs the `DOGSLED_MATCH_KEY_SECRET` environment variable. Every dialect gets the same construction. |

Dogsled compiles each function to SQL for every model dialect: Snowflake, BigQuery,
Databricks, PostgreSQL, DuckDB, MySQL, and ClickHouse.

A model's `where` filters rows, and `dedupe` removes duplicates. Dogsled compiles
`dedupe` to `QUALIFY ROW_NUMBER() OVER (...)` on dialects that support `QUALIFY`. To
rename a column, give it a new `name` and select the raw column in `expr`.

`dogsled model profile suggest cleaning` returns a `model_expr` for each suggestion
when one applies: a column expression that you can add to a staging model. To get
suggestions for a table, run the following command:

```bash
dogsled model profile suggest cleaning raw.customers --integration duckdb --json
```

## Entity graph metadata catalog

Entity graph resolution specs use the same field metadata contract. When a source's
model metadata is available, the entity graph inherits it for profile and attribute
fields. Resolution specs can add `semantic_overrides` with entity-specific
descriptions, roles, tags, owners, and quality notes.

The compiler writes the metadata catalog with a JSON column type for each dialect, as
the following table shows:

| Dialect family              | Metadata type |
| --------------------------- | ------------- |
| Snowflake                   | `VARIANT`     |
| BigQuery, DuckDB, and MySQL | `JSON`        |
| PostgreSQL and pgvector     | `JSONB`       |
| Redshift                    | `SUPER`       |
| Databricks                  | `STRING`      |
| ClickHouse                  | `String`      |

Review queues, survivorship rules, and coding agents can read the catalog to learn
what each entity attribute means, without reading the source files.

## Recommended workflow

To add quality gates to a project, follow these steps:

1. Write or import field metadata at the earliest source boundary.
1. Run `dogsled extract validate` with `--semantic-check=strict` before other specs
   rely on a resource's output.
1. Keep existing ETL quality gates by mapping them to `tests`, `expect`, or cleaning
   expressions in staging models.
1. Run `dogsled model validate --semantic-check=strict` before you compile or run
   models.
1. Use `dogsled model test` to review generated SQL, and
   `dogsled model expect run --runner ./runner.js --json` for quality gates that run.
1. Run `dogsled model profile suggest cleaning` on noisy source tables, and add the
   suggested `model_expr` values to a staging model.
1. Keep assertions that Dogsled can't express in their original tool until Dogsled has
   an equivalent contract, and record that gap in the handoff or pull request.
