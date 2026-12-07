# Protocol

This page describes the messages that Dogsled's extract, embed, and load stages exchange.
Read it to pipe, capture, or replay an extraction, or to write a program that produces or
consumes these messages.

## Message format

Each message is one line of JSON. Data messages go to standard output, and control
messages go to standard error. Every message has `"_v": 1` and a `type`. The examples on
this page are output from `dogsled extract run`.

The loader skips empty lines, refuses a line longer than 16 MiB, and fails on a data
message with an unknown `type`.

The following table lists the message types:

| Type               | Stream          | Purpose                                                      |
| ------------------ | --------------- | ------------------------------------------------------------ |
| `SCHEMA`           | Standard output | Declares a stream's columns, primary key, and load strategy. |
| `RECORD`           | Standard output | Carries one row.                                             |
| `STATE`            | Standard output | Records where the extraction stopped.                        |
| `BATCH`            | Standard output | Points at files of records.                                  |
| `REPLACE`          | Standard output | Replaces a slice of a stream's rows.                         |
| `FILE`             | Standard output | Copies one file unchanged.                                   |
| `LOG`              | Standard error  | Carries a log line, and can carry a named event.             |
| `METRIC`           | Standard error  | Carries counters for a stream.                               |
| `PIPELINE_SUMMARY` | Standard error  | Summarizes a pipeline run.                                   |

## Data messages (standard output)

The following sections describe each data message.

### The `SCHEMA` message

`SCHEMA` declares a stream's columns, primary key, and load strategy before the stream's
records:

```json
{
  "_v": 1,
  "type": "SCHEMA",
  "stream": "orders",
  "schema": {
    "columns": [
      { "name": "order_id", "type": "integer", "primary_key": true },
      { "name": "customer", "type": "string" },
      { "name": "amount", "type": "number" },
      { "name": "ordered_at", "type": "timestamp" }
    ]
  },
  "key_properties": ["order_id"],
  "load_strategy": "full_refresh"
}
```

A `SCHEMA` message can also carry `cursor_field`, `partition_by`, and `schema_behavior`.

### The `RECORD` message

`RECORD` carries one row:

```json
{
  "_v": 1,
  "type": "RECORD",
  "stream": "orders",
  "record": {
    "order_id": 1,
    "customer": "ada",
    "amount": 120.5,
    "ordered_at": "2026-01-03T00:00:00.000Z"
  },
  "time_extracted": "2026-10-22T00:19:34.543Z"
}
```

A `RECORD` must follow its stream's `SCHEMA`. The loader fails on a `RECORD` for a stream
that has no `SCHEMA` yet.

### The `STATE` message

`STATE` records where the extraction stopped. Incremental streams carry the cursor:

```json
{
  "_v": 1,
  "type": "STATE",
  "stream": "tickets",
  "value": {
    "record_count": 7,
    "cursor_field": "updated_at",
    "cursor_type": "timestamp",
    "cursor_value": "2026-01-07T00:00:00.000Z",
    "last_run_at": "2026-10-21T23:13:46.661Z"
  }
}
```

`cursor_type` is `string`, `number`, `integer`, `timestamp`, or `lsn`. A stream that
fans out over many iterations, such as a `for_each` resource, can add a `partition` to its
`STATE` messages. Consumers then keep one bookmark for each stream and partition.

The `STATE` of a file stream carries only `record_count` and `last_run_at`. The state file
keeps the list of files that the stream has read.

The loader writes each `STATE` to standard output after it finishes loading the stream's
earlier records, so that a scheduler can store where the extraction stopped.

### The `BATCH` message

`BATCH` points at files of records instead of inlining them, for large extractions
(`dogsled extract run --batch`):

```json
{
  "_v": 1,
  "type": "BATCH",
  "stream": "users",
  "encoding": { "format": "jsonl" },
  "manifest": ["file:///home/me/shop/batch/users/users-0.jsonl"]
}
```

`encoding.format` is `jsonl`, with an optional `"compression": "gzip"`, or `parquet`.

### The `REPLACE` message

`REPLACE` replaces a slice of a stream's rows. The loader deletes the rows whose `key`
column equals one of `values`, and then writes the rows that follow for those values. It
also deletes the rows when no rows follow. Incremental document resources send one
`REPLACE` for each changed file and stream, so that a file that has fewer chunks leaves
no old chunks behind:

```json
{
  "_v": 1,
  "type": "REPLACE",
  "stream": "handbook__chunks",
  "key": "document_id",
  "values": ["4b1c5e0f9a2d7c3b8e6f1a0d9c2b7e4f5a3c8d1e6b0f9a2c7d4e1b8f3a6c5d0e"]
}
```

A `REPLACE` follows the stream's `SCHEMA` and comes before any `RECORD` for its values.
`key` must be a column of the stream, and `values` holds 1 to 1,000 strings. Table
destinations apply it. File destinations write each run's rows as new files and ignore
it.

### The `FILE` message

`FILE` copies one file unchanged. A file resource with `source.kind: copy` sends one
`FILE` for each file:

```json
{
  "_v": 1,
  "type": "FILE",
  "stream": "drops",
  "uri": "file:///tmp/dogsled-copy-0SiVZT/1",
  "relative_key": "2026/report.csv",
  "size": 20,
  "source_key": "2026/report.csv",
  "modified": "2026-11-19T19:35:54.922Z"
}
```

A `FILE` message has the following fields:

| Field          | Description                                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uri`          | A temporary file that the extractor made, on the same machine.                                                                                                                      |
| `relative_key` | The file's path below the folder where the resource's `path` starts. The loader writes the file to `STREAM/RELATIVE_KEY` at the destination.                                        |
| `size`         | The file's size in bytes. The loader refuses a temporary file of another size.                                                                                                      |
| `source_key`   | Optional. The file's key in the source, without a bucket, scheme, or host. For the path `incoming/**/*`, it's `incoming/2026/report.csv` where `relative_key` is `2026/report.csv`. |
| `modified`     | Optional. When the source says that the file last changed: an ISO 8601 date-time with up to nine fraction digits and then `Z` or `±HH:MM`.                                          |

A sender leaves out `source_key` or `modified` when it doesn't have the value. A writer can
record them: an S3 or GCS destination stores them as object metadata, but only when its
`object_metadata` is set.

The loader follows these rules for a `FILE`:

- It writes the file's bytes to the destination and then deletes the temporary file. The
  extractor treats a deleted file as written.
- It refuses a key with a backslash, a control character, or an empty, `.`, or `..`
  folder, and a final S3 or GCS key longer than 1,024 bytes.
- It takes only a regular file with one link, in a folder whose name starts with
  `dogsled-copy-`. The folder must be a real folder that belongs to the loader's user and
  that other users can't write to. On Windows, the loader skips the owner and mode checks.
  The extractor makes its folder this way.
- Only `local`, `s3`, and `gcs` destinations take a `FILE`. A table destination, or a
  loader that predates this message, fails on it instead of skipping the file.

A `FILE` has no `SCHEMA` and no `RECORD`. Because the loader moves or deletes the file, a
`FILE` needs exactly one loader: a second loader that reads the same messages would find
the temporary file gone.

While the extractor waits for the loader, it writes an empty line about once a second.
Readers skip the line, and the write fails after the reader closes its end of the pipe.
Under `dogsled pipeline`, the pipeline holds that end, so it stops the extractor with a
signal instead.

## Control messages (standard error)

The following sections describe each control message. `--log-format pretty` prints the
same information in a form for people.

### The `LOG` message

`LOG` carries a `level` (`debug`, `info`, `warn`, or `error`), a `message`, and a `time`.
It can also carry an `event` name with `attributes` for programs. The extractor reports
its progress as `LOG` messages whose `event` starts with `progress.`, such as
`progress.resource_start` and `progress.run_complete`. In a run with vector column
instructions, the embed stage logs one `embedding.vector_column` event for each column, and
the loader logs `embedding.vector_column_prepared` once it has prepared a column's table and
checked its label, with a moving column's phase. See
[Vector column labels](vector-column-labels.md#reports).

### The `METRIC` message

`METRIC` carries counters for a stream, such as records emitted and API calls:

```json
{
  "_v": 1,
  "type": "METRIC",
  "stream": "orders",
  "metrics": {
    "files_listed": 1,
    "files_skipped": 0,
    "files_processed": 1,
    "bytes_downloaded": 159,
    "records_emitted": 5
  },
  "time": "2026-10-21T23:03:45.332Z"
}
```

The counters are `records_emitted`, `api_calls`, `duration_ms`, `output_wait_ms`, `batch_files`,
`batch_bytes`, `files_listed`, `files_skipped`, `files_processed`, `bytes_downloaded`,
`estimated_requests`, `estimated_credits`, `estimate_confidence`, `seed_rows_total`,
`seed_rows_executed`, `documents_emitted`, `chunks_emitted`, `parse_errors_emitted`, and
the embedding counters `embedding_api_calls`, `embedding_tokens_processed`,
`embedding_tokens_truncated`, `embedding_duration_ms`, `embedding_records_processed`, and
`embedding_inputs_rejected`. A run with [vector column instructions](vector-column-labels.md)
adds `embedding_characters_sent`. A file resource that reads rows or documents adds
`files_deferred`, the files that the cap or a staged run's disk left for a later run. A
copy resource adds `files_selected`, `files_deferred`,
`files_already_copied`, `files_changed_at_source`, and `copy_report_omitted`, and names
its per-file report in `copy_report`, a path relative to the extractor's folder. For
what they mean, see [Copy files as they are](../guides/extract-from-files.md#copy-files-as-they-are).
A message carries only the counters that apply.

`output_wait_ms` is the part of `duration_ms` that the stream's messages waited for the
reader of standard output, such as a loader that is writing a file, to take earlier
messages. Time when several messages waited at once, such as those of `for_each`
iterations, counts once. `dogsled extract run` adds it to the message that carries a
Resource's `duration_ms` when it's above 0. The extractor measures the wait only where
standard output makes it wait for the reader, as a pipe does on Linux and macOS. On
Windows, Node.js writes to a pipe synchronously, so the time spent blocked stays in
`duration_ms` and `output_wait_ms` stays 0.

### The `PIPELINE_SUMMARY` message

`dogsled pipeline` and `dogsled runner run` write a `PIPELINE_SUMMARY` message as the last
line on standard error. It has the following fields:

- `integration`, `elapsed_seconds`, and `total_streams`.
- `succeeded`, `failed`, and `skipped`: the number of streams with each result.
- `total_records_extracted`, `total_rows_loaded`, and `total_api_calls`.
- `streams`: each stream's `status` (`success`, `failure`, or `skipped`),
  `records_extracted`, `records_emitted`, `rows_loaded`, `api_calls`, `extract_ms`,
  `load_ms`, and `duration_ms`. A stream can also have `output_wait_ms`, `error`,
  `error_code`, and, when it's skipped, `skipped_reason` (`for_each_parent_empty`,
  `for_each_incomplete_bindings`, `timeout`, or `circuit_breaker`).

A stream's times are in milliseconds:

- `extract_ms`: the `duration_ms` of the stream's `METRIC` messages, less their
  `output_wait_ms`, plus the embedder's time in a pipeline that embeds.
- `output_wait_ms`: the time the extractor waited for the next stage to take its output.
  The summary leaves it out when it's 0 or when the extractor didn't report it.
- `load_ms`: the time the loader spent loading the stream into a table. For a `local`,
  `s3`, or `gcs` destination, it's the time during which the loader was converting and
  writing at least one of the stream's files, including files that a staged run writes
  to its staging folder. A file destination reports no `rows_loaded`.
- `duration_ms`: `extract_ms`, `output_wait_ms`, and `load_ms` together. Extraction and
  loading overlap, so it can be longer than the run.

## Run summary file

With `--output-dir`, `dogsled extract run` writes a `run_summary.json` file to that folder
instead of a message on a stream. The file has `"_v": 1`, `"type": "RUN_SUMMARY"`,
`integration`, `started_at`, `completed_at`, `elapsed_ms`, `status` (`success`,
`partial_success`, or `failure`), an optional `failure_reason`, `totals`, and the result
of each resource in `resources`.

## Other message types

Dogsled's protocol definitions include two more types that no Dogsled command writes. A `LINEAGE` data message carries column lineage, and the loader accepts and
ignores it. A `PROGRESS` control message carries a progress event, and `dogsled pipeline`
reads its `resource_skip` events.

## Publishing a staged load

`dogsled load publish --staged-dir <dir> --fence stdin` lets the program that runs it
decide when files and tables may start. It is a command that program runs, not a stage
of a pipeline. Its standard input takes one JSON line per message:

- `{"type":"LEASE","ttl_ms":30000}`: files and tables may start for that many
  milliseconds, at most 60,000, from when the line arrives. A lease only moves forward.
- `{"type":"STOP","reason":"..."}`: nothing starts again.

End of input, a line it cannot read, a lapsed lease, `SIGTERM` and `SIGINT` stop new
work too. Work already started runs to its end: a table's transaction commits or rolls
back, so it is never cut off by a stop. Without `--fence`, publish starts everything at
once.

Standard output gets one JSON line per event:

- `{"type":"START","unit":"table:public.orders","stream":"orders"}` before a file or
  table starts. File units are named `file:<key>`.
- `{"type":"DONE","unit":"...","target":"...","bytes":0,"rows":0,"ms":0}` once it is
  visible; files have no `rows`. A table's `rows` is what the run staged. If the
  destination found no staging table and moved nothing, the line adds
  `"alreadyPublished":true`: an earlier try may have published the table, or something
  else, such as the sweep of a later staged load, may have dropped it, and the
  destination cannot tell which.
- `{"type":"FAIL","unit":"...","error":"..."}` when a unit fails. The loader
  stops starting new units. If BigQuery's job outcome is unresolved, this line
  adds `"outcome":"unknown"`, the `jobId`, and the `location` when available.
  Use these fields to reconcile the job before retrying or discarding staging.
- `{"type":"END","status":"complete","done":0,"failed":0,"left":0}` last. `status` is
  `complete`, `stopped` or `failed`, and a stopped publish adds `reason`.

It exits `0` only when everything was published. Standard error carries `LOG` and
`METRIC` messages as usual.

## Column types

A column's `type` is `string`, `integer`, `number`, `boolean`, `timestamp`, `array`,
`object`, or `vector`. `dogsled embed` adds `vector` columns, which also have a
`dimension` and can have `embedded_from`: the source `column`, the `provider`, the
`model`, and an optional `distance_metric` (`cosine`, `l2`, or `dot`).

## Load strategies

The load strategies are `append`, `merge` (upsert on the primary key), and
`full_refresh`. For more information, see
[Load data](../guides/load-data.md#load-strategies).

## Exit codes

Dogsled commands exit with the following codes:

- `0`: success.
- `1`: runtime failure.
- `2`: validation failure.
- `3`: detected drift, for example when `dogsled model seed diff` finds that the table and
  the CSV file differ.
