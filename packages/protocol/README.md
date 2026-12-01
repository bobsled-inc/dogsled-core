# @bobsled-inc/protocol

The `@bobsled-inc/protocol` package defines the messages that Dogsled extractors,
enrichers, and loaders exchange, plus the column types, load strategies, exit codes,
and errors that the other packages share. This page describes the package for
contributors. For the user reference, see [Protocol](../../docs/reference/protocol.md).

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own. Applications can import its runtime error classes from
`@bobsled-inc/dogsled/errors`.

## Where it fits

Data flows between stages as newline-delimited JSON. `@bobsled-inc/extractor` writes
data messages to standard output, and `@bobsled-inc/loader` reads them from standard
input. `@bobsled-inc/embedder` reads and rewrites the same messages between them.
Every stage writes control messages to standard error.

This package is the base of the dependency graph: it imports no other workspace
package, and its only runtime dependency is `zod`.

## Messages

Every message has `"_v": 1` and a `type`. The following table lists the message
types:

| Type               | Written to         | Purpose                                                       |
| ------------------ | ------------------ | ------------------------------------------------------------- |
| `SCHEMA`           | Standard output    | Declares a stream's columns before its records.               |
| `RECORD`           | Standard output    | Carries one record.                                           |
| `STATE`            | Standard output    | Checkpoints incremental extraction.                           |
| `BATCH`            | Standard output    | Points at batch files instead of inlining records.            |
| `REPLACE`          | Standard output    | Replaces the rows whose `key` column has one of `values`.     |
| `FILE`             | Standard output    | Copies one file as it is.                                     |
| `LINEAGE`          | Standard output    | Records the upstream columns of one output column.            |
| `LOG`              | Standard error     | Carries a log line, with an optional `event` and attributes.  |
| `METRIC`           | Standard error     | Carries counters, such as records emitted and API calls.      |
| `PROGRESS`         | Standard error     | Reports run and resource events, such as `resource_complete`. |
| `RUN_SUMMARY`      | `run_summary.json` | Summarizes an `extract run` that has `--output-dir`.          |
| `PIPELINE_SUMMARY` | Standard error     | Summarizes a `dogsled pipeline` run.                          |

### Data messages

A `SCHEMA` message declares the structure of a stream before any records:

```json
{
  "_v": 1,
  "type": "SCHEMA",
  "stream": "repos",
  "schema": {
    "columns": [
      { "name": "id", "type": "integer", "primary_key": true },
      { "name": "name", "type": "string" },
      { "name": "stargazers_count", "type": "integer" },
      { "name": "created_at", "type": "timestamp" }
    ]
  },
  "key_properties": ["id"],
  "load_strategy": "merge",
  "cursor_field": "updated_at"
}
```

A `RECORD` message carries one record of a stream:

```json
{
  "_v": 1,
  "type": "RECORD",
  "stream": "repos",
  "record": {
    "id": 1,
    "name": "dogsled",
    "stargazers_count": 42,
    "created_at": "2024-01-15T00:00:00Z"
  },
  "time_extracted": "2025-03-31T12:00:00Z"
}
```

A `STATE` message checkpoints incremental extraction after a batch of records:

```json
{
  "_v": 1,
  "type": "STATE",
  "stream": "repos",
  "value": {
    "cursor_field": "updated_at",
    "cursor_value": "2025-03-31T12:00:00Z",
    "record_count": 150
  }
}
```

A `BATCH` message points at batch files for large extractions. Batches use JSON Lines
unless you choose Parquet:

```json
{
  "_v": 1,
  "type": "BATCH",
  "stream": "repos",
  "encoding": { "format": "parquet" },
  "manifest": ["file:///tmp/batch/repos/001.parquet", "file:///tmp/batch/repos/002.parquet"]
}
```

### Control messages

A `LOG` message carries a level and a message:

```json
{
  "_v": 1,
  "type": "LOG",
  "level": "info",
  "message": "Extracting repos page 3",
  "time": "2025-03-31T12:00:01Z"
}
```

A `METRIC` message carries counters for a stream:

```json
{
  "_v": 1,
  "type": "METRIC",
  "stream": "repos",
  "metrics": { "records_emitted": 150, "api_calls": 3, "duration_ms": 1200 },
  "time": "2025-03-31T12:00:02Z"
}
```

## Column types

The following table lists the column types that a `SCHEMA` message can declare:

| Type        | Description                     |
| ----------- | ------------------------------- |
| `string`    | Text                            |
| `integer`   | Whole numbers                   |
| `number`    | Floating point                  |
| `boolean`   | True or false                   |
| `timestamp` | ISO 8601 date and time          |
| `array`     | JSON array                      |
| `object`    | JSON object                     |
| `vector`    | Fixed-dimension embedding array |

### Vector columns

Embedding workflows use `vector` columns. A vector column must include a
`dimension`:

```json
{
  "name": "body_embedding",
  "type": "vector",
  "dimension": 1536
}
```

`dogsled embed` adds vector columns, and loader destinations that support vectors
store them.

## Load strategies

The following table lists the load strategies that a `SCHEMA` message can declare:

| Strategy       | Description                                                                  |
| -------------- | ---------------------------------------------------------------------------- |
| `append`       | Insert all records (duplicates possible)                                     |
| `merge`        | Upsert on `key_properties` (deduplicated)                                    |
| `full_refresh` | Replace the stream's rows; destination schema repair is destination-specific |

The optional `schema_behavior` field controls schema changes separately. `evolve`
adds compatible columns, and `strict` and `freeze` apply the destination's contract
for drift. During `full_refresh`, Snowflake's default `evolve` behavior can replace
a drifted table; that's a destination behavior, not a protocol schema mode.

## Exit codes

The following table lists the exit codes that Dogsled commands share:

| Code | Constant          | Meaning                    |
| ---- | ----------------- | -------------------------- |
| 0    | `EXIT_SUCCESS`    | Success                    |
| 1    | `EXIT_ERROR`      | Runtime or system error    |
| 2    | `EXIT_VALIDATION` | User input or schema error |
| 3    | `EXIT_DRIFT`      | Changes detected (plan)    |

## Usage

The following example narrows a value with a type guard and raises a validation
error:

```typescript
import type { SchemaMessage, RecordMessage, StdoutMessage } from '@bobsled-inc/protocol';
import { CommandError, EXIT_VALIDATION, isColumnType, isLoadStrategy } from '@bobsled-inc/protocol';

// Type guard usage
if (isColumnType(value)) {
  // value is narrowed to ColumnType
}

// Error handling
throw new CommandError('Invalid configuration', EXIT_VALIDATION);
```

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/protocol build
pnpm --filter @bobsled-inc/protocol typecheck
pnpm --filter @bobsled-inc/protocol test
```

## License

Apache-2.0. See [LICENSE](LICENSE).

## Related documentation

- [Protocol](../../docs/reference/protocol.md): every message, with real output.
- [Concepts](../../docs/concepts.md): how extractors, loaders, and the protocol fit
  together.
