# Model profiler user guide

The model profiler is a read-only diagnostic command for Dogsled projects. It samples
warehouse data, infers what each column probably means, and returns confidence-scored
evidence that people and coding agents can review before they change specs. For a
tutorial, see [Profile a table](profiler-quickstart.md).

## Command syntax

The profiler has two forms:

```bash
dogsled model profile TABLE [options]
dogsled model profile suggest cleaning TABLE [options]
```

Replace `TABLE` with a source reference, a model name, or a table identifier. For more
information, see [Table resolution](#table-resolution).

The command accepts the following options:

| Option                    | Description                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--integration HANDLE`    | Selects one integration. Required when the project has more than one integration.                                                                            |
| `--runner PATH`           | Uses a custom runner module instead of a runner that Dogsled builds from the integration.                                                                    |
| `--secrets PATH`          | A YAML file that overlays environment values when Dogsled builds the integration runner.                                                                     |
| `--sample-size ROWS`      | The number of rows to sample. The default is `500`, and the maximum is `100000`.                                                                             |
| `--confidence-min NUMBER` | Keeps only the inferences, candidates, and suggestions that have at least this confidence. Accepts a number from `0` to `1`, such as `.5`.                   |
| `--json`                  | Prints one JSON line. JSON is also the default when standard output isn't a terminal, when `CI` is `1` or `true`, or when `DOGSLED_OUTPUT_FORMAT` is `json`. |
| `-q`, `--quiet`           | Suppresses human status logs. JSON output also suppresses them.                                                                                              |

## Queries that the profiler runs

For each profiled table, the command runs the following statements:

```sql
SELECT COUNT(*) AS row_count FROM RESOLVED_TABLE;
SELECT * FROM RESOLVED_TABLE LIMIT SAMPLE_SIZE;
```

Replace the following:

- `RESOLVED_TABLE`: the table that the profiler resolved, quoted for the dialect.
- `SAMPLE_SIZE`: the value of `--sample-size`.

The sample is the first rows that the warehouse returns, not a random sample. When you
profile a model that has `columns[].references`, the command also samples the referenced
models, so that foreign key inference can compare the observed values.

The profiler accepts one-, two-, or three-part identifiers whose parts are simple names.
It rejects any other text instead of passing raw SQL to the warehouse.

## Table resolution

The profiler resolves the `TABLE` argument in the following order:

1. An exact source reference, such as `ecom.raw_customers`.
1. A model name, such as `fct_orders`.
1. A source name or a physical table name that matches, such as `raw_customers`. If more
   than one source matches, the command fails and asks for the full source reference.
1. A physical table reference, such as `RAW.RAW_CUSTOMERS`.

Prefer a source reference or a model name. They carry the column metadata from your YAML
and let the profiler use a model's `references` to sample foreign key targets.

## Runner requirements

If you omit `--runner`, the command resolves the active integration through
`@bobsled-inc/connections`. Use `--secrets` when the integration uses environment
placeholders and you want a local YAML file to supply the values.

A custom runner module exports a `run` function, which every runner module needs, and a
`query` function that the profiler calls. It can also export a `close` function:

```ts
query(sql: string): Promise<Array<Record<string, unknown>>>;
close?(): Promise<void> | void;
```

Custom runner modules are useful for tests, demos, and adapter development:

```js
export async function run() {}

export async function query(sql) {
  if (/COUNT\(\*\)/i.test(sql)) return [{ row_count: 100 }];
  return [{ id: 'c1', email: 'ops@example.com' }];
}
```

## Output shape

The `model profile` command prints the following JSON:

```json
{
  "command": "model.profile",
  "ok": true,
  "report": {
    "table": "RAW.RAW_CUSTOMERS",
    "rowCount": 1000,
    "sampleSize": 500,
    "columns": [],
    "pkCandidates": [],
    "fkCandidates": [],
    "cleaningSuggestions": []
  }
}
```

The `model profile suggest cleaning` command prints the following JSON:

```json
{
  "command": "model.profile.suggest.cleaning",
  "ok": true,
  "table": "RAW.RAW_CUSTOMERS",
  "suggestions": []
}
```

YAML output has the same report or suggestion payload without the JSON wrapper.

## Column inferences

Each column has the following fields:

- `dataType`: the type that your YAML declares, or a type that the profiler infers from
  the sample values.
- `nullRate`, `distinctCount`, and `distinctRate`: shape signals from the sample.
- `valueDistribution`: the most common sampled values and their rates.
- `typeInference`: the scalar kind, which is one of `string`, `integer`, `number`,
  `boolean`, `timestamp`, `date`, `array`, `object`, `null`, or `mixed`.
- `formatInference`: the string format, which is one of `email`, `phone`, `url`,
  `iso8601`, `uuid`, `mixed`, or `null`.
- `semanticRoleInference`: the likely semantic role, such as `entity_id`, `identifier`,
  `name`, `email`, `phone`, `url`, `measure`, `currency`, `count`, `rate`, or a timestamp
  role.
- `anomalies`: the quality signals that the profiler detected.

Every inference has `confidence` and `evidence` fields. Use confidence to order your
review. It isn't proof that an inference is correct.

## Key candidates

Primary key candidates use the uniqueness, the non-null rate, and the name of the
columns in the sample. Each candidate has a `recommendation` of `primary_key`, `review`,
or `not_recommended`.

Foreign key candidates use one of two modes:

- **Name-only mode** applies to `_id` columns when no target samples are available. It
  produces lower-confidence candidates for review.
- **Target-backed mode** applies to model columns that have `references`. The profiler
  samples the key column of the referenced model, and it reports the hit rate, the
  uniqueness of the target, and the name score as evidence.

The profiler ignores empty or null-only target samples, so an empty target table can't
produce a false foreign key suggestion.

## Cleaning suggestions

The profiler suggests cleaning for the columns whose sample has a high rate of values
that need it. Each suggestion has the fields `column`, `transforms`, `model_expr`,
`confidence`, `evidence`, and `rationale`.

The confidence of a suggestion is `0.45 + rate × 0.5`, where `rate` is the share of
sampled values that trigger the rule, rounded to four decimal places. A rule that
triggers at 10 percent has a confidence of `0.5`, and a rule that triggers at 100 percent
has a confidence of `0.95`. To require a trigger rate of at least 50 percent, use
`--confidence-min 0.7`. For the `normalize_company` rule and the URL prefix rule, `rate`
is the highest of the related rates in the evidence.

### Detection rules

The profiler normalizes column names before it matches them: it splits camelCase words,
lowercases the name, and replaces every run of other characters with an underscore. The
table lists the normalized forms.

| Pattern                                | Column (normalized)                                                                       | Trigger rate | Transforms                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------- |
| Empty strings                          | any                                                                                       | 10% or more  | `nullif_empty`                                                                |
| Leading or trailing whitespace         | any                                                                                       | 10% or more  | `trim`                                                                        |
| Repeated internal whitespace           | any                                                                                       | 10% or more  | `collapse_whitespace`                                                         |
| Mixed email casing                     | contains `email`                                                                          | 10% or more  | `normalize_email`                                                             |
| Email address                          | contains `email`                                                                          | 60% or more  | `extract_email_domain`                                                        |
| Email plus-addressing                  | contains `email`                                                                          | 10% or more  | `strip_email_subaddress`, `normalize_email`                                   |
| Mixed casing                           | contains `domain` or `name`                                                               | 10% or more  | `lowercase`                                                                   |
| Lowercase short codes                  | `state` or ends with `_state`, and values of 3 characters or fewer with lowercase letters | 10% or more  | `uppercase`                                                                   |
| Legal entity suffix                    | contains `company` or `account`, or equals `name`                                         | 10% or more  | `normalize_company`                                                           |
| Trading-as marker                      | contains `company` or `account`, or equals `name`                                         | 10% or more  | `strip_trading_as`, `normalize_company`                                       |
| Full URL with path, query, or fragment | contains `domain`, `website`, or `url`                                                    | 10% or more  | `extract_domain`                                                              |
| URL or protocol prefix                 | contains `domain`, `website`, or `url`                                                    | 10% or more  | `strip_protocol`, `strip_www`, `lowercase`                                    |
| Phone number with non-digits           | contains `phone` or `mobile`                                                              | 10% or more  | `normalize_phone`, preceded by `strip_phone_extension` when extensions appear |
| Accented characters                    | any                                                                                       | 10% or more  | `strip_accents`                                                               |
| Formatted number                       | any                                                                                       | 60% or more  | `parse_number`                                                                |
| ISO 8601 date string                   | doesn't end with `_at` or `_date`                                                         | 80% or more  | `parse_dates`                                                                 |
| US or EU slash date                    | doesn't end with `_at` or `_date`                                                         | 80% or more  | `parse_date_us` or `parse_date_eu`                                            |
| US state name or code                  | `state` or ends with `_state`                                                             | 60% or more  | `normalize_state`                                                             |

Suggestions are proposals. The command doesn't change source data or apply transforms.
Review a suggestion before you turn it into a model expression or an entity graph
standardize rule.

### Model expressions

Every transform that the profiler emits has a Model Spec function, so each suggestion
has a `model_expr` that you can paste into the `expr` of a model column. When a
suggestion lists several transforms, `model_expr` applies them in order, starting with the
innermost.

| Transform                         | Model Spec function                               |
| --------------------------------- | ------------------------------------------------- |
| `trim`                            | `trim(col)`                                       |
| `lowercase`                       | `lower(col)`                                      |
| `uppercase`                       | `upper(col)`                                      |
| `collapse_whitespace`             | `collapse_whitespace(col)`                        |
| `nullif_empty`                    | `nullif_empty(col)`                               |
| `normalize_email`                 | `normalize_email(col)`                            |
| `extract_email_domain`            | `extract_email_domain(col)`                       |
| `strip_email_subaddress`          | `strip_email_subaddress(col)`                     |
| `strip_accents`                   | `strip_accents(col)`                              |
| `normalize_company`               | `normalize_company(col)`                          |
| `strip_trading_as`                | `strip_trading_as(col)`                           |
| `strip_www` / `strip_protocol`    | `strip_www(col)`                                  |
| `extract_domain`                  | `extract_domain(col)`                             |
| `normalize_phone`                 | `normalize_phone(col)`                            |
| `strip_phone_extension`           | `strip_phone_extension(col)`                      |
| `normalize_state`                 | `normalize_state(col)`                            |
| `parse_number`                    | `parse_number(col)`                               |
| `parse_dates`                     | `parse_date(col, 'iso8601')`                      |
| `parse_date_us` / `parse_date_eu` | `parse_date(col, 'us')` / `parse_date(col, 'eu')` |

### Use a suggestion

To use a suggestion, copy its `model_expr` into a column of a model:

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

```yaml
# A column of a Model Spec model
columns:
  - name: name_clean
    expr: normalize_company(NAME)
```

To use a suggestion in an entity graph `standardize` rule, copy its `transforms` list:

```yaml
standardize:
  - field: NAME
    transforms: [normalize_company]
```

> [!NOTE]
> The profiler can suggest `parse_dates`, `parse_date_us`, and `parse_date_eu`. Those
> names aren't valid in `standardize.transforms`. Parse dates in a model instead, with
> `parse_date(col, 'iso8601')`, `parse_date(col, 'us')`, or `parse_date(col, 'eu')`.

## Anomalies

The profiler detects the following anomalies:

- `mixed_types`: incompatible scalar kinds in one column.
- `inconsistent_casing`: alphabetic strings with mixed lowercase, uppercase, and
  title-like casing.
- `parseable_subfields`: valid JSON objects or arrays that are stored as strings.

The subfield detector parses the value with `JSON.parse`. It ignores strings that only
look like JSON.

## Confidence filtering

Use `--confidence-min` to reduce noise:

```bash
dogsled model profile customer_revenue --integration warehouse --confidence-min 0.9 --json
```

Filtering happens after the scan. It removes the low-confidence inferences, candidates,
and suggestions. It doesn't change `rowCount`, `sampleSize`, or the sampled evidence.

## Workflow for coding agents

To use the profiler when a coding agent writes models or entity graph configuration,
follow these steps:

1. Run `dogsled model validate --integration HANDLE`.
1. Profile the candidate sources or models with `--json`.
1. Inspect the high-confidence `cleaningSuggestions` before you draft standardization
   rules or model expressions.
1. Inspect `pkCandidates` and `fkCandidates` before you set `primary_key`, `grain`, or
   `references`.
1. Keep the profiler output as evidence in the pull request description when it drove a
   change to a spec.

The `model-profiler` Built-in Skill describes the same workflow. Its source is in
[`.agents/skills/model-profiler/SKILL.md`](../../../.agents/skills/model-profiler/SKILL.md).

## Limitations

- The profiler describes the sample. Distinct counts, distributions, anomalies, and hit
  rates come from the sample only, and the sample is the first rows that the warehouse
  returns.
- `COUNT(*)` is exact, and it can be expensive on very large tables.
- A physical table reference must be a simple one-, two-, or three-part identifier.
- Target-backed foreign key scoring uses only the `references` of model columns. When
  you profile a source or a physical table, you get name-only candidates, and you can't
  supply a target.
- Cleaning suggestions don't change data, and Dogsled doesn't apply them. To apply a
  suggestion, add its expression to a model or a rule to an entity graph.
