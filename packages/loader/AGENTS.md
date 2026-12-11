# @bobsled-inc/loader — Agent Guide

<!-- last-reviewed: 2026-12-03 -->

Reads Dogsled protocol messages from stdin and loads data into destinations (files or databases).

---

## Adding a New File Destination

Use the `/add-file-destination` skill for the full workflow. See root AGENTS.md Builder's Skill Index.

Condensed checklist:

1. Implement `FileDestination` in `runtime/destinations/<name>.ts` (DI interface, dynamic SDK import, lazy caching, `normalizeDestinationPath()`, `publish()` returns URI)
2. Add Zod config variant to `schemas/config.ts` (discriminated union on `dest`)
3. Add to factory in `runtime/destinations/index.ts` (`DestinationKind`, `DestinationConfig`, `createDestination()`)
4. Add check function in `commands/check.ts` (DI pattern with `CheckDependencies`)
5. Write tests in `tests/unit/destinations/<name>.test.ts` (mock client, validation, traversal rejection)

**Reference impl**: `s3.ts` (85 lines), `local.ts`, `gcs.ts`

## Adding a New Database Destination

Use the `/add-database-destination` skill for the full workflow. See root AGENTS.md Builder's Skill Index.

Condensed checklist:

1. Implement `DatabaseDestination` in `runtime/destinations/<name>.ts` (all 6 interface methods: `initialize`, `ensureTable`, `loadAndFinalize`, `close`, `getTruncatedTables`, `setTruncatedTables`)
2. Add type mapping function (protocol `ColumnType` to target DB types)
3. Add Zod config variant to `schemas/config.ts` (discriminated union on `dest`)
4. Wire into factory in `commands/run.ts` (`isDatabaseDestConfig`, `createDefaultDatabaseDestination`)
5. Add check function in `commands/check.ts` (connect + `SELECT 1`)
6. Write tests in `tests/unit/destinations/<name>.test.ts` (all 3 strategies, schema evolution, staging cleanup)

**Reference impls**: `duckdb.ts` (simpler), `bigquery.ts` (complex)

## Key Behaviors

- **Two loader paths**: `runFileLoader` (local/gcs/s3) and `runDatabaseLoader` (duckdb/bigquery)
- **System columns**: `_time_extracted` (set by extractor), `_dogsled_loaded_at` (set by loader at merge time). Constants in `database.ts` as `SYSTEM_COLUMNS`
- **Load strategies**: append (insert), merge (staging + MERGE by key_properties), full_refresh (truncate-on-first-flush)
- **Per-stream strategy resolution**: CLI `--stream-load-strategy` for that stream > CLI `--load-strategy` > SCHEMA `load_strategy` per-stream > fallback `append`
- **Schema evolution**: New columns auto-added via ALTER TABLE; type conflicts error
- **Staging table pattern**: Prefix `_dogsled_stg_` unified across all destinations
- **RECORD enrichment**: `_time_extracted` added in `run.ts` before buffering
- **BATCH passthrough**: Points at extractor-created files; skips JS-level parsing
- **STATE forwarding**: Forwarded to stdout after flushing buffered records
- **File writes**: `runFileLoader` converts and publishes a buffer's file while it reads on, and waits for that file before it writes the next buffer, a BATCH, a STATE or the end of input: one file in flight, in order, so memory and temp disk stay as `--buffer-size` sets them. A failed write destroys the input and fails the run with that write's error. Keep the columns a file converts with read before its first await: a SCHEMA can change them while it is in flight. The extractor of a pipeline with one unstaged destination saves its cursor when it sends STATE, so when the last writes fail that cursor can be past up to two buffers per stream (`packages/dogsled/docs/library-api.md`); don't let more files go in flight
- **File load time**: `runFileLoader` adds `stream` (the protocol stream) and `loadMs` to the line it logs for each file it writes or stages, and for each copy in JSON logs, and `dogsled pipeline` adds `loadMs` to the stream's `load_ms` as it does for a table's `loaded N rows` line. `StreamWriteTime` measures the time the stream had a file in flight since its previous line, so files in flight together count once; don't time each file on its own. The line carries no `rowsAffected`: a file destination reports no rows
- **Config validation**: Zod discriminated union on `dest` field. `loadStrategy` is optional (per-stream from protocol is the normal path)
- **Error handling**: `handleRunError` uses `process.exitCode` instead of `process.exit()` for clean event loop drain
- **RecordBuffer**: Sanitizes stream names (non-alphanumeric replaced) for safe temp file paths
- **Temp dir**: Caller-provided `tempRootDir` is never deleted by the loader
- **Vector contract**: Protocol `vector` columns require a `dimension`; dimension changes should be treated as schema conflicts, not silent evolutions

## Database Destination Notes

- **DuckDB**: SQL built with `read_json()` typed columns; staging tables use TEMP tables
- **DuckDB / DuckLake vectors**: `vector` columns map to fixed-length `FLOAT[N]`
- **BigQuery**: Load via `table.load()` API; merge via staging table + MERGE matched on key columns only. Never bound the target by the staging batch's partition dates: a key's partition value can change between loads, and the hidden row is inserted again as a duplicate
- **BigQuery vectors**: `vector` columns map to repeated `FLOAT64`
- **BigQuery auto-optimization**: Tables partitioned by `DATE(partition_by | timestamp cursor_field | _time_extracted)`, clustered by cursor_field + key_properties (up to 4). Clustering updated via `table.setMetadata()` (not ALTER TABLE)
- **BigQuery type normalization**: `normalizeBqType()` maps legacy aliases (`INTEGER` -> `INT64`, etc.) before schema comparison
- **BigQuery `schemaUpdateOptions`**: `ALLOW_FIELD_ADDITION` only valid with `WRITE_APPEND`, not `WRITE_TRUNCATE`
- **Snowflake vectors**: `vector` columns require schema-aware mapping to `VECTOR(FLOAT, N)`
- **Postgres / pgvector**: `vector` columns map to `vector(N)`; standard Postgres destinations must ensure the `pgvector` extension before loading
- **ClickHouse**: vectors map to `Array(Float32)`; merge uses a staging table plus a winners table (`LIMIT 1 BY` deduplication and a `>=` time guard) and synchronous mutations
- **Databricks vectors**: `vector` columns map to `ARRAY<FLOAT>`, read back from `full_data_type`. Labels need Unity Catalog (`system.information_schema.columns` of the catalog). Dogsled never turns on Delta column mapping, so a drop or rename of a column is refused, also on a table that has it. Text values use backslash escapes only. Not verified on a live workspace
- **Turbopuffer**: document IDs are strings derived from key columns, merge is an upsert, and `full_refresh` calls `deleteAll()` once per namespace
- **Elasticsearch**: vector mappings must include explicit `dims`, preferably from `SchemaColumn.dimension`
- **Chroma**: expects an `embedding` or `vector` column and treats the rest of the record as metadata/document fields
- **Dynamic imports**: BigQuery and GCS SDKs imported dynamically (optional peer deps)
- **DI interfaces**: `BigQueryClientLike`, `DuckDbDatabaseLike` enable unit testing without real services
- **Both destinations track truncated tables** per-instance for full_refresh idempotency

## Unsupported Vector Destinations

These destinations should fail fast with user-facing validation errors when `vector` columns appear:

- MySQL
- SQLite
- MSSQL

## File Destination Notes

- **local**: Moves converted file into output directory
- **gcs**: Dynamic import of `@google-cloud/storage` (optional peer dep)
- **s3**: The SDK never retries a request whose body is a stream, so `withRetry` with `isS3RetryableError` is a PutObject's only retry. SDK errors carry the status in `$metadata.httpStatusCode`, not `code`: retry a 5xx or 429 and the transient names, including the handler's `TimeoutError`, never another 4xx
- **Path safety**: Destination paths normalized and reject traversal outside configured root/prefix
- **FILE copy**: `runFileLoader` writes each FILE's temp file as it is with `publish(..., { copy: true })`, which sets no content type, then deletes it, because the extractor counts a deleted file as written. A failed write ends the run and the loader stops reading. Database destinations and `--dry-run` fail on FILE. The rules for keys and temp files are in `docs/reference/protocol.md`. On S3 and GCS a copy stores `object_metadata` as object metadata, each value percent-encoded (`encodeObjectMetadata` in `destinations/types.ts`), and with none set it stores no tags at all. `copyMetadata` in `run-file-loader.ts` adds `dogsled-source` and `dogsled-source-modified` only when `object_metadata` is set, and only if they fit in 2,048 bytes, so a long source key leaves its entry off with a warning instead of failing the write. `--object-metadata` values are literal text: `run-cli.ts` expands no `$NAME` in them, because dogsled sends them as written and never resolves them. `publish` hands on the checksum the destination computed (`onStoredChecksum`: S3 `sha256`, GCS `crc32c`), and the JSON log line of each copy carries `stream`, `relative_key` and `destination_checksum`, which `dogsled pipeline` writes into the extractor's copy report. Text logs leave those fields out, so a source key never prints unescaped
- **Stream subfolder**: Opt-in `streamSubfolder` (`--stream-subfolder`, `stream_subfolder`) places files at `<stream>/<subfolder>/<stream>-<n>.<ext>`. Its rule is `isValidStreamSubfolder` in `@bobsled-inc/protocol`, shared with the `dogsled.yml` schema. Unset, the path is exactly `<stream>/<stream>-<n>.<ext>`

## Staged Mode

- `run --staged-dir` writes only to staging; `publish` and `discard` take the same destination flags and finish it later. The folder must be private: its manifest names tables and keys.
- Staged destinations are listed in `runtime/staged/manifest.ts`; every other destination is refused. A database destination joins by implementing `StagingDestination` (`destinations/database.ts`).
- Only `append` and `full_refresh` streams stage. `merge` streams load as before, and FILE copies still write at once: their keys are fixed, so a failed run rewrites the same object.
- Nothing that changes rows may reach a target before publish: no first-flush TRUNCATE, `WRITE_TRUNCATE`, `DELETE FROM` or table replacement. REPLACE deletes run in the table's publish transaction.
- PostgreSQL publishes each table in one transaction and uses DELETE, not TRUNCATE, for a full refresh so readers never wait. Other adapters use their destination's publication guarantees. ClickHouse can apply changes across multiple partitions, and a failed publish can leave earlier partition changes visible.
- A staging table holds only rows its run loaded: a stream that loaded nothing drops its staging when the run ends and keeps only its REPLACE deletes (`created: false`). Publish must read an empty or missing staging table as published before it truncates or deletes anything, or a retry after a lost commit empties the target.
- A publish that ran may be sent again, and its failure may hide a commit. Each try of the BigQuery publish sends its script under a job ID of its own (`dogsled-publish-<uuid>`), which every resend within that try shares, whether the loader's `bqRetry` or the client library sends it: BigQuery answers a resend with a 409, and `sendPublishJob` takes the job that exists, so the script runs once. A new job ID per try does not block the retry after a concurrent-update abort, because that retry is a separate loop. `jobs.get` needs the location of a job outside the US and EU multi-regions, and nothing else here knows it, so the publish job is sent and looked up in the location of the staging table (`stagingMetadata.location`), not only in a configured one. If polling fails, `settlePublishJob` asks BigQuery for the job and waits until it is DONE, for as long as the attempt allows (`load publish` hands the destination `--staged-deadline` as `publishDeadlineAt`, and `settlePublishJob` works the wait out with `publishJobWaitMs` when it starts to wait, not when publish starts, so a table whose job fails late gets only the time that is left: that time, less the completion margin, and at least ten minutes; thirty minutes without a deadline; the clock ends the wait, not a count of looks, so a test fakes `Date` as well as the timers): a script that still runs would show staging full, and the publish would fail although it commits a moment later. A job that still runs after the wait is cancelled (`cancelPublishJob`), and the loader waits for it to end: with an error means BigQuery rolled the transaction back and nothing was published, and without one the script had committed. A 404 for the job is `unknown`, never 'it did not run': a job in another location answers 404 as well, so a 404 goes through the staging read like any other answer that settles nothing. The script also acts only `IF (SELECT COUNT(*) FROM <staging>) > 0` inside its transaction, as a second line. When BigQuery cannot say how the job ended, and after an error that follows the COMMIT in Snowflake, staging is read again (`stagingIsSpent`): empty or missing staging counts as published, anything else fails with the original error. BigQuery and Snowflake also count staging before they publish (`assertStagedRows`): no rows means an earlier publish moved them, the run's count means publish, and any other count is refused. Postgres counts inside its own transaction. The drop after the commit is best effort and only logs: a unit that fails makes the host discard the run and keep its cursor, and the next run loads the same rows again. The drop after a Snowflake replace of a drifted target is the exception and stays strict, because that replace never empties staging: a drop that fails fails the publish. A staging table that expired or was swept before publish also reads as published, so a CLI user must publish within three days.
- BigQuery and Snowflake stage in subclasses that the factory builds (`BigQueryStagingDestination`, `SnowflakeStagingDestination` in `*-staging.ts`), which keeps their base files under the hard size budget. Snowflake publishes each table on its own connection, because a session holds one transaction. A drifted Snowflake full refresh replaces its target at publish (`deferReplace`); a fallback to a direct load replaces it first. Staged mode refuses `--reconcile-schema`.
- Databricks and ClickHouse stage the same way (`databricks-staging.ts`, `clickhouse-staging.ts`). A Databricks append has no transaction to empty staging with: it keeps one publish time in a staging table property and inserts with `REPLACE WHERE` on it, never a session setting, which SQL warehouses refuse. That statement reads the target, so publish sends it again on a Delta write conflict (`isDeltaConflict`); the kept time makes a repeat safe. Publish reads "no columns" as "already published", so `prepareStagingTable` reads staging's columns back after CREATE and loads directly when none come back: `system.information_schema` lists no `hive_metastore` tables. ClickHouse moves partitions; a REPLACE delete runs once (staging's comment records it), and `EXCHANGE TABLES` leaves a marker comment until publish restores the target's own. EXCHANGE is sent once, never through `withRetry`: a resend after a lost reply swaps the tables back, so after an error the marker on the target says whether the swap happened. An append drops staging only when it is empty. Only a MergeTree-family target that feeds no materialized view and is not replicated stages, and only for a user who holds `PUBLISH_PRIVILEGES` on the target and on staging. `CHECK GRANT` shows that before staging exists; it takes no FORMAT clause, so it runs through `execText`, not `query`. Any other target loads directly.
- Databricks and ClickHouse follow the rule above after their publish statement. The drop of staging only logs, so a failed drop does not fail a publish that committed; a recheck that cannot read the target, or a move that times out, still fails it with its own error. Databricks reads the target for the rows of the kept publish time (`buildDatabricksPublishedSql`) when the statement fails, and counts it published only when their number is exactly the staged count (`holdsStagedRows`): rows of an earlier try with the same time must not pass for this statement's commit. That covers an append and a full refresh. A ClickHouse append reads staging when a move fails (`remainingRows`): empty means every partition moved. After EXCHANGE, staging holds the old rows, so empty staging says nothing there; the marker comment on the target does (`exchange()` reads it), and it stays until the old table is dropped, because a rerun that finds no marker swaps the tables back. Restoring the target's comment only logs when it fails. A full refresh by partitions repeats with the same result and needs no read. Both count staging before they publish (`assertStagedRows`): Databricks and a ClickHouse full refresh of a `MergeTree` or `SharedMergeTree` table (`EXACT_COUNT_ENGINES`) need the run's count, and treat none as nothing to move, because INSERT OVERWRITE, a swap or a replace by partitions of an empty table would empty the target. A ClickHouse append, and a full refresh of any other engine, refuse only more than the run's count: a rerun finds fewer once some partitions moved, and Replacing, Summing, Aggregating and Collapsing MergeTrees collapse rows at insert (`optimize_on_insert`, which the server turns on by default; `CLICKHOUSE_INSERT_SETTINGS` sets only `date_time_input_format`) and in merges, so their staging, which takes the target's engine, can hold fewer rows than the run staged. A full refresh whose rows all cancel in such an engine looks like nothing staged, and leaves the target as it is. A new run that finds its staging table already there drops it and makes it again, once per table and process (`prepared`, `dropLeftover`). Databricks does it because a leftover carries the earlier try's rows and its kept publish time, which the exact recheck could not tell from this run's. ClickHouse does it after it takes the marker comment that names that table off the target, and takes it off even when the table is gone (a swap's drop can work while giving the comment back fails, or the process can die between the two), because no count shows a stale swap marker, which would make the new publish read a swap as done and drop the new rows, or a leftover `SLICES_DELETED_COMMENT`, which would make it skip its deletes. The count stays as a backstop for a batch that a resent insert loaded twice, except where rows collapse (the engines named above): a doubled batch can pass the count there and publish doubled sums, as a direct load would. A repeat of an attempt whose publish committed appends again, as it does in the other destinations.
- ClickHouse publish is not one transaction. REPLACE slices are deleted before their new rows move in, and a table's partitions appear one at a time, so readers can see a slice missing, or old and new partitions together, until publish ends. Only a full refresh on an Atomic or Shared database switches at once. A move that fails on a later partition (a lock timeout, insert back-pressure, `max_parts_to_move`) leaves the earlier ones published, and the next run loads them again. The client gives up on a statement after `request_timeout`, 60 seconds for a load, while the server may still move parts, and `remainingRows` would then read staging too early; so `publish` reads `--staged-deadline` and builds the destination, once when publish starts, with `publishRequestTimeoutMs` (up to ten minutes, bounded by the time left less the completion margin, never under 60 seconds). Staging also holds `ALTER ADD COLUMN` and `ALTER MODIFY COLUMN` in `PUBLISH_PRIVILEGES`, because `matchColumns` gives it a column that the target gained during the run.
- Postgres staging is UNLOGGED, which a crash empties without dropping it. Publish passes the manifest's `rows` to `publishStagedTable` (`StagedTablePublish.rows`) and counts the staging table inside the transaction, before it deletes anything: another count fails the publish, which also catches an insert sent twice after a lost COMMIT and a rerun of one attempt that reused a leftover table. The table is `CREATE ... AS SELECT <the columns the loader writes> ... WITH NO DATA`, never `LIKE` the target: `LIKE` copies NOT NULL but no default, identity or generation expression, which a direct load leaves to the target.
- `discardStaged` removes the manifest after it dropped everything, so a later `load publish` fails instead of reporting success for files and tables that no longer exist. It keeps the manifest when a drop failed, so a second discard knows what is left. It marks the manifest incomplete before it drops anything, because publish refuses an incomplete manifest: a discard that stops part way (a failed drop, a dead process) must not leave a manifest that publish trusts while some tables or files are gone, which publish reads as already published.
- A table's `DONE` line carries the rows the run staged (`rows`, from the manifest), whatever the destination returned, and `alreadyPublished: true` when the destination reported no staging table (`StagedPublishResult`). A missing table may be an earlier commit or a table that something else dropped, such as the sweep of a later staged load, and the destination cannot tell which, so a host must not read `rows` as the rows this publish moved.
- A staged stop for disk or time is a `CommandError` with a `code` payload. `handleRunError` logs it as `error_code`, `parseStderrLine` in `dogsled` puts it on the summary as `stop`, and `runProjectPipeline` returns it in `result.errors`. The loader's code is snake_case; `publicStopCode()` maps it to `STAGING_DISK_FULL` or `STAGING_DEADLINE`, in the style of `PIPELINE_FAILED`, and a public code must not change after release. Staged files (`StagingDiskGuard`) and warehouse buffers (`createBufferDiskGuard`) check the disk, and so does `dogsled`'s capture of a run with several destinations (`watchCaptureDisk`).
- Staging tables are `_dogsled_stg_<yyyymmdd>_<12 hex of the load identity>_<table>`. Each load uses a fresh identity, including when a host reuses its attempt label. The date lets later loads drop leftovers more than three days old.
- Staged warehouse streams buffer on disk (`runtime/staged/disk-buffer.ts`) and do not flush on STATE: nothing in staging is visible, and the host saves state after publish.
- `publish --fence stdin` follows the lease contract in `docs/reference/protocol.md`; a lane checks the lease each time it takes a unit.

## Format Notes

- `jsonl`, `csv`, `parquet` written with DuckDB `COPY`
- `arrow` uses `arrowIPCAll()` and writes IPC buffers to disk
- Arrays and objects mapped to `VARCHAR` for portability across formats

## Commands

| Command   | Purpose                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `run`     | Main loader — reads protocol, routes to file or database loader. `--dry-run` previews strategy table |
| `publish` | Makes a staged load visible: uploads its files, moves its staged rows one table per transaction      |
| `discard` | Drops a staged load's staging tables and files                                                       |
| `check`   | Validates destination connectivity (DuckDB writable, BigQuery dataset exists, GCS bucket exists)     |
| `query`   | Runs SQL against DuckDB or BigQuery (`--dest duckdb\|bigquery`), outputs TSV                         |

## Development

```bash
pnpm --filter @bobsled-inc/loader build
pnpm --filter @bobsled-inc/loader typecheck
pnpm --filter @bobsled-inc/loader lint
pnpm --filter @bobsled-inc/loader test:unit
```
