# @bobsled-inc/extractor — Agent Guide

<!-- last-reviewed: 2026-12-04 -->

YAML-driven data extraction CLI supporting API, warehouse/database, and MCP sources with Dogsled protocol JSONL messages.

---

## Adding a New Warehouse Source

Use the `/add-warehouse-source` skill for the full workflow.

Condensed steps:

1. Add connection + auth schemas in `framework/core/warehouse.ts`
2. Add integration spec variant in `framework/extractor/resource.ts`
3. Implement `WarehouseClient` in `runtime/<dialect>-client.ts`
4. Add case to `createWarehouseClient()` factory in `runtime/warehouse-client.ts`
5. Add dialect to `warehouse-query-builder.ts` (quoting, placeholders, table qualification)
6. Add type mappings in `runtime/warehouse-type-mapper.ts`
7. Types auto-derive from Zod — no manual type changes needed

## Adding a New Pagination Strategy

1. Add variant to `PaginationSchema` discriminated union in `framework/extractor/pagination.ts`
2. Add async generator function in `runtime/pagination.ts`, or `runtime/mcp-pagination.ts` for MCP
3. Add case to the `switch` in both `paginate()` and `paginateMcpTool()`
4. Types auto-derive

## Adding a New Auth Type

1. Add variant to `AuthSchema` union in `framework/core/auth.ts`
2. Add a handler in `framework/runtime/auth-handlers/`
3. Add case to the `getAuthHandler()` switch in `framework/runtime/auth-handlers/index.ts`
4. Types auto-derive

## Adding MCP Support to an Integration

1. Set transport type to `mcp_http` or `mcp_stdio` in the integration file
2. Define resources with `tool` block (tool_name, arguments) instead of `api` block
3. Use MCP pagination types: `mcp_cursor`, `mcp_offset`, `mcp_page_number`
4. Auth: bearer, api-key, oauth2, or none (configured on transport)

## Security Invariants — Must Follow

- **SSRF**: The request planner in `@bobsled-inc/api-resource` rejects endpoints outside the integration origin, and `client.ts` checks override and redirect URLs with `isSameOrigin`. Pagination checks next-page URLs with `isSameOrigin`. MCP HTTP transport uses DNS pre-resolution and private host blocking
- **Path traversal**: `assertPathContained` in `common.ts` resolves symlinks via `realpathSync`. Emitter checks output file paths
- **OAuth HTTPS**: `token_url` schema enforces `https://` prefix
- **Header injection**: `api-key` `header`, static `headers` and `optional_headers` keys validated against regex + restricted header blocklist; resolved values are rejected on control characters. An `optional_headers` entry is omitted (never failed) when its variable is absent or empty, and a declared `headers` entry of the same name wins
- **File size**: Integration and resource specs capped at 1 MB before parsing
- **Retry-After cap**: Rate limiter caps server-directed delays at 5 minutes
- **MCP stdio sandboxing**: Exact reviewed shapes only — `npx -y @ergut/mcp-bigquery-server@1.0.4` with project/location arguments, or `uvx mcp-snowflake-server==0.4.0`. Interpreters, containers, arbitrary packages/options, mutable versions, path separators, and unapproved env keys are rejected
- **SQL injection**: Warehouse query builder uses dialect-aware identifier quoting and parameterized queries; Iceberg and Delta, which take no bind parameters, inline escaped cursor values

## Key Patterns

- **Types from Zod**: Domain types in `types/index.ts` derive from `z.infer<typeof Schema>`. Never duplicate types manually
- **Discriminated unions**: Auth (`z.union`) and Pagination (`z.discriminatedUnion`) narrow exhaustively on `type`
- **`.strict()` by default**: Zod object schemas for YAML specs use `.strict()` to catch typos
- **Env var indirection**: Secrets never in YAML. Auth fields use `${{ env.VAR }}` references resolved at call time
- **Async generators**: Pagination strategies yield pages one at a time for bounded memory
- **Pagination**: Preserve every returned record, including identical pages at distinct positions. A repeated HTTP continuation or 10,000 consecutive empty pages with a continuation fail the listing before state advances. MCP session cursors may repeat. The extraction CLI passes its `--timeout` signal into active HTTP and MCP calls. Never report a safety stop as a complete listing. Offset listings (`offset`, `mcp_offset`) advance by the items in the page array that `record_path` names, never by the requested limit (`createOffsetProgress`); a path that can select part of a page (filter, slice) advances by the limit. Page-number listings (`page_number`, `mcp_page_number`; `createPageNumberProgress`) with a whole-page `record_path` read to `total_pages_path` whatever each page holds; without it, a requested page size ends them only at a page shorter than both that size and an earlier page, so a server's lower cap never ends a listing. They ask for the same page size on every page, since page numbers count pages of that size; a record limit cuts the last page instead. The 10th identical page in a row with fewer records than requested fails the listing when it would read on (not at the declared total or the record limit), with or without a total; full-size pages never count. A server that repeats a last page as long as the longest page with changing records (such as a timestamp) isn't caught; don't add a length-based stop for it, because every page of a capped API is shorter than requested and as long as the longest page.
- **Parallel pages**: `rate_limit.max_in_flight` (HTTP only, default 1) lets an `offset` or `page_number` listing send page requests ahead (`runtime/positional-pagination.ts`). Only a `record_path` that names the whole page (`countPageItems` defined) reads ahead; a filter or slice reads one page at a time at any value. The 10,000-empty-page and identical-page guards count pages in emission order. Pages are emitted in order with their own request input. An offset listing stops where one request at a time would: a page whose length differs from the first page's aborts the requests sent ahead, and the listing reads on one page at a time. A `page_number` listing with requests ahead and no `total_pages_path` also stops at a page shorter than the longest before it
- **Atomic state writes**: `state.ts` uses write-tmp-then-rename for crash safety
- **Staged state**: `--staged-state` (a pipeline's own option) keeps what a run saves in a private file until `commit-state` saves it through the backend. File sources only: a CDC slot moves with the saved state. A file source writes the file under `--no-state-write` too, because a pipeline with several destinations cannot read its files from STATE messages
- **Staged disk**: a staged pipeline passes `--staged-disk <folder>` and `--staged-disk-reserve <bytes>`, and with several destinations `--staged-capture-destinations <n>`. `StagingDisk` (`runtime/staging-disk.ts`) checks the free disk before each file after the run's first read file; a Resource that reads rows or documents stops when the next file (its size times 3 plus 16 MiB; 256 MiB when the size is unknown) would pass the reserve, or with a capture when `(used + next) × (1 + n)` would. `fits()` and `fileRead()` read the free disk on either side of each file, and once 64 MiB of files were measured that growth per byte replaces 3 when larger, capped at 50, so disk used between files never counts. The run's first file, and a file that grows far more than earlier ones, can still hit the loader's `STAGING_DISK_FULL` on every retry. Breaking out of the read loop leaves the rest unread for `FileStateTracker.next()`, as the file cap does. Only the run's first file skips the check, not each Resource's: a later Resource's first file on a full disk would make the loader fail every retry. So a later Resource waits while an earlier one reads a backlog; a possible later fix reads first the Resource that deferred everything in the previous run. A run whose load replaces the table (`full_refresh`, `--full-refresh`, or `extract.table.load_strategy: full_refresh`) never stops early, and the pipeline sends no disk flags when a destination, the pipeline, or a Resource loads with `full_refresh`, which turns the early stop off for every Resource of that run. Copies and other sources ignore it
- **Message protocol**: stdout = data (such as SCHEMA/RECORD/STATE), stderr = control (such as LOG/METRIC). Version field `_v: 1` on every message
- **Output wait**: the emitter counts, per stream, the time messages waited for 'drain', their own or one queued before them; time when several waited, such as `for_each` iterations, counts once. A METRIC of `extract run` that carries a Resource's `duration_ms` adds `emitter.takeOutputWait(stream, duration)` and calls `emitter.startOutputWait(stream)` where that duration starts, so a wait before it, such as the SCHEMA write before a `for_each` Resource, isn't charged to it; and `dogsled pipeline` takes that time out of `extract_ms`. Input-matrix cells run at once and each send a METRIC, so each runs inside `emitter.withOwnOutputWait()`. Add the field to a new METRIC of `extract run` with `duration_ms`. `topup` and `lookup` leave it out: `dogsled pipeline`, its only reader, runs only `extract run`
- **Load strategy resolution**: `emitSchema()` derives `load_strategy` via cascade: YAML override > fullRefresh flag > file `incremental_append` (append) > incremental+PKs inference > full_refresh. `resolveLoadStrategy()` helper in `schema-message.ts`
- **Copy Resources**: `source.kind: copy` runs `runtime/file-copy-extractor.ts`, which sends one FILE message per file and saves state only after the loader has deleted every temp file. It needs a loader on a pipe, so it refuses `--no-state-write` and output to a file or terminal. It warns that a copy needs a loader only before the loader has deleted any file, and only once the first FILE sent has waited 5 s or the time it takes at 8 MiB/s, if longer; later sends don't restart that wait: a healthy loader takes seconds per large file. Behaviour and limits are in `docs/guides/extract-from-files.md`
- **Copy checks**: every copy download is pinned to the listed version (`pinVersion`: S3 `If-Match` on `etagAsListed`, never the lowercased `etag` and never `VersionId`; the GCS generation; local size and mtime; SFTP passes `expected`). A pin that fails is a `SourceChangedError` or `SFTP_FILE_CHANGED`: skip the file with a warning and `tracker.failed`, never `tracker.read`, so it keeps a retry token or holds the cutoff. Only a missing object is a change (S3 `NoSuchKey`, GCS "No such object"); a missing bucket fails. An SFTP `FSTAT` without size and mtime is not a change: the download returns `pinned: false` and is size checked (a resume still refuses). A run in which every selected file changed fails. A size or checksum mismatch, including the S3 SDK's `Checksum mismatch` and GCS `CONTENT_DOWNLOAD_MISMATCH` (`ContentMismatchError`), downloads again, three downloads in all, then fails before FILE. Only `etagMd5` in `s3-file-client.ts` may read an ETag as MD5; a composite checksum checks size only. The report (`runtime/copy-report.ts`) is removed when a run starts and written before state: sorted by source key, at most 10,000 lines, no bucket, host, URI or time of the run. A `--limit` preview neither removes nor writes it. `dogsled pipeline` fills its `destination_checksum` from the loader's log, and only warns when it can't
- **File state**: `runtime/file-state.ts` shares `file_state: 2` across file Resources. S3 and GCS copies can compact state. Row and document Resources opt in with `replication.cursor.compact_state`. The cutoff never moves back or passes a known unread file without a retry token. Save retry tokens only before the cutoff and check them first. Rebuild tokens from each listing so deleted files drop out. Read earlier state once with its original semantics
- **Warehouse client factory**: Dynamic `import()` in `warehouse-client.ts` lazy-loads dialect clients to avoid unnecessary dependency loading
- **CDC metadata normalization**: `warehouse-extractor.ts` normalizes Snowflake METADATA$, BigQuery \_CHANGE_TYPE, and Delta CDF columns to standard `_change_type` / `_is_update`
- **Error taxonomy**: `errors.ts` classifies errors as transient (retryable), config (fail-fast), or data (fail-fast)
- **Request retries**: `RateLimiter.fetchWithRetry` gives a read its own `timeout_ms` per attempt and reads a successful body inside the attempt (`readBody`), so a stalled or dropped read retries one request. Only a known network code retries (`request-failure.ts`). Parse after `readBody` returns, so a bad document is never requested again. A caller that changes data passes `idempotent: false` (Actions and activation do) and keeps the earlier loop: one deadline for all attempts, the configured `retry_on`, no retry of the body read. `onRetry` reports each retry of a read; extraction logs it as an `http.request_retry` warning
- **Dual-dispatch**: `extract-resource.ts` routes to HTTP or MCP page iterators based on transport type

## Error Handling

| Error type                                    | When to use                   | Behavior                    |
| --------------------------------------------- | ----------------------------- | --------------------------- |
| `CommandError` (from `@bobsled-inc/protocol`) | User-facing CLI errors        | Sets exitCode, clean output |
| `ExtractorTransientError`                     | Network, timeout, rate limit  | Retryable                   |
| `ExtractorConfigError`                        | Auth failures, tool not found | Fail-fast, not retryable    |
| `ExtractorDataError`                          | Parsing, validation           | Fail-fast, not retryable    |

Top-level catch in `index.ts` converts all `Error` instances to clean CLI output (no stack traces).

## Common Pitfalls

- **Never hardcode secrets in YAML** — always use `${{ env.VAR }}` references, or `*_env` fields where the schema requires them
- **Endpoint must start with `/` or stay on the integration origin** — other origins are rejected
- **Integration names must be snake_case** — validated by Zod schema and `SAFE_NAME_RE`
- **State dir must be within project root** — enforced by `assertPathContained` with symlink resolution
- **`--limit` runs are always non-durable previews** — state is never persisted, even when state advancement is otherwise enabled
- **Normalization warnings** routed through ControlLogger (not raw stderr)
- **HTTP client follows same-origin redirects** — up to 5 hops, origin checked on each hop
- **`extractRecords()` filters non-object items** — only plain objects pass through
- **Integer/number cursors reject relative durations** — relative durations only valid for timestamp cursors
- **`incremental_merge` requires `primary_key`** — Zod schema validates at parse time

## Development

```bash
pnpm --filter @bobsled-inc/extractor build
pnpm --filter @bobsled-inc/extractor typecheck
pnpm --filter @bobsled-inc/extractor lint
pnpm --filter @bobsled-inc/extractor test:unit
```

Tests are in `tests/unit/` and `tests/integration/`. Test fixtures in `tests/fixtures/`.
