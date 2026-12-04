# API extraction throughput benchmark

This page describes an opt-in benchmark of API extraction throughput and reports a
baseline. It's for maintainers who change API extraction, pagination, or the loader.
The benchmark runs complete pipelines through `runProjectPipeline`, the entry point that
hosts use: the real extractor and loader processes read a paged API and write Parquet
files. Only the API is a local double.

## What the benchmark runs

Each run builds a temporary Project with one integration, one Resource, and one
pipeline, and runs it once with invocation-local state. The pieces are as follows:

- **The API.** A paged JSON API on a random `127.0.0.1` port
  (`tests/integration/helpers/paged-api.ts`). Integrations accept only HTTPS base URLs,
  so the API serves HTTPS with a throwaway certificate that the run trusts through
  `NODE_EXTRA_CA_CERTS`. The run sets `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1` in its
  own environment, which is the documented way to read an API on your own machine. The
  benchmark changes no guard.
- **The Resource.** `GET /items` with `offset` or `cursor` pagination and a `limit`
  query parameter. Each row has six fields, including a padding string that sets the
  row's JSON size. Rows have distinct `id` values, so the benchmark can tell which rows
  arrived.
- **The destination.** `type: local` with `format: parquet`. A local destination runs
  the same file loader as `s3` and `gcs`: the loader buffers records, writes the buffer
  to a temporary JSON Lines file, converts that file to Parquet with DuckDB, and
  publishes the Parquet file. Local publishes with a rename where S3 uploads, so the
  results leave out upload time.

You can set the following for the API:

- The number of rows and the bytes of JSON in each row.
- The `limit` that the Resource requests, and the most rows that the server returns in
  one page (its cap). A page holds the smaller of the two.
- A fixed delay before each response, plus jitter drawn uniformly from a seeded
  generator, so a run repeats.
- `offset` or `cursor` pagination.

The API counts requests, rows, and bytes, and records when each request arrives and
when its response ends.

### Rate limits

An HTTP integration without `rate_limit` uses the default rate limit, which was 10
requests per second with a burst of 20 in the version measured in [Results](#results).
Most scenarios set `requests_per_second` and `burst` to 100,000 so that the limit never
applies and the results show the pipeline itself. The `default-rate-limit` scenario keeps
the default.

## Report

Each scenario prints one JSON line, and the run ends with a Markdown table. The
following table describes the main fields:

| Field                       | Meaning                                                                                                                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pages`                     | Requests that the server counted.                                                                                                                                                      |
| `rowsServed`, `rowsLoaded`  | Rows that the server returned, and rows in the Parquet output. `distinctIds` and `servedRanges` show which rows arrived.                                                               |
| `wallMs`                    | Time from the call to `runProjectPipeline` until it returns.                                                                                                                           |
| `serverMs`                  | Time with at least one request in flight, from its arrival to the end of its response, latency included. While requests don't overlap, it equals `serverSumMs`, the sum over requests. |
| `outsideHttpMs`             | `wallMs - serverMs`: the time spent outside HTTP.                                                                                                                                      |
| `startupMs`                 | Time until the first request arrives: Project resolution, process start, and the extractor's own setup.                                                                                |
| `gapsMs`                    | Time between one response and the next request, summed over the listing. The median gap times the number of gaps is the steady work per page; the rest is `stallMs`, longer pauses.    |
| `tailMs`                    | Time from the last response until `runProjectPipeline` returns: the loader's last flush, and process exit.                                                                             |
| `overlappedMs`              | `max(serverMs, outsideHttpMs)`: the wall time if fetching fully overlapped all other work. `headroomMs` is `wallMs - overlappedMs`, the most that reading ahead could save.            |
| `summary`                   | `extract_ms`, `output_wait_ms`, `load_ms`, and `api_calls` of the Resource from the run's `PIPELINE_SUMMARY` message. `metrics` is the matching `PipelineRunMetrics` entry.            |
| `loaderMs`                  | The loader's own `conversion_ms` and `publish_ms` metrics, summed over flushes.                                                                                                        |
| `cpuMs`, `lifetimeMs`       | CPU time (user and system, all threads) and lifetime of each stage process. `spawnedAtMs` is when each started.                                                                        |
| `pagesPerSec`, `rowsPerSec` | Requests and rows served per second of wall time. `mbPerSec` is the megabytes of JSON served per second of wall time.                                                                  |

`load_ms` is the time during which the loader was converting or publishing a Parquet file.
`output_wait_ms` is the time that the extractor waited for the loader to read its output,
and `extract_ms` leaves it out. In the results measured before December 4, 2026, `load_ms`
is 0 and `extract_ms` includes that wait, because the file loader reported only its
`conversion_ms` and `publish_ms` metrics and the extractor didn't measure the wait.

## Scenarios

The benchmark has the following preset scenarios:

| Scenario             | Suite    | Pagination | Rows      | Limit, cap   | Row bytes | Latency          | Rate limit | What it shows                                                          |
| -------------------- | -------- | ---------- | --------- | ------------ | --------: | ---------------- | ---------- | ---------------------------------------------------------------------- |
| `request-bound`      | `quick`  | `offset`   | 30,000    | 100, 100     |       256 | 50 ms            | 100,000/s  | A run that waits on the API.                                           |
| `loader-bound`       | `quick`  | `cursor`   | 200,000   | 1,000, 1,000 |       512 | 0 ms             | 100,000/s  | A run that waits on the pipeline.                                      |
| `default-rate-limit` | `quick`  | `cursor`   | 10,000    | 100, 100     |       256 | 0 ms             | Default    | The integration's default rate limit.                                  |
| `request-bound-full` | `full`   | `cursor`   | 200,000   | 100, 100     |       256 | 200 ms + 0–50 ms | 100,000/s  | 2,000 pages at a few hundred milliseconds each.                        |
| `loader-bound-full`  | `full`   | `cursor`   | 1,000,000 | 1,000, 1,000 |       512 | 0 ms             | 100,000/s  | 513 MB of JSON.                                                        |
| `page-count`         | `pages`  | `cursor`   | 105,000   | 10, 10       |       128 | 0 ms             | 100,000/s  | Whether a Resource reads all of a listing longer than 10,000 pages.    |
| `capped-offset`      | `capped` | `offset`   | 5,000     | 1,000, 500   |       256 | 0 ms             | 100,000/s  | Offset paging against a server that returns fewer rows than requested. |

Every scenario except `capped-offset` fails if a row is missing from the Parquet output.
Every scenario fails if the Parquet output holds a different number of rows than the
server returned.

## Run the benchmark

Before you begin, build the workspace with `pnpm build`. In this repository,
`runProjectPipeline` starts the extractor and loader from their TypeScript sources through
`tsx`, and those sources import the built workspace packages.

To run the `quick` suite, run the following command from the repository root:

```bash
API_EXTRACT_BENCHMARK=1 pnpm --filter @bobsled-inc/dogsled exec vitest run \
  --config vitest.integration.config.ts tests/integration/api-extract.bench.test.ts
```

The benchmark lives in the integration suite, which `pnpm test:unit` and CI don't run,
and it's skipped unless `API_EXTRACT_BENCHMARK` is `1`. It needs no credentials and no
network access beyond loopback.

The benchmark reads the following settings:

| Variable                        | Default | Meaning                                                                                                |
| ------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `API_EXTRACT_BENCHMARK_SUITE`   | `quick` | A comma-separated list of `quick`, `full`, `pages`, `capped`, and `custom`.                            |
| `API_EXTRACT_BENCHMARK_SAMPLES` | `1`     | Runs of each scenario. The report shows the run with the median wall time and lists every wall time.   |
| `API_EXTRACT_BENCHMARK_LOAD`    | Unset   | `discard` replaces the loader with a process that reads and drops its input, to time extraction alone. |
| `API_EXTRACT_BENCHMARK_PROFILE` | Unset   | A folder for one V8 CPU profile of each stage process.                                                 |
| `API_EXTRACT_BENCHMARK_KEEP`    | Unset   | `1` keeps each temporary Project, including its `pipeline.log`, and prints its path.                   |

The `custom` scenario reads `API_EXTRACT_BENCHMARK_PAGINATION` (`cursor`),
`API_EXTRACT_BENCHMARK_ROWS` (`30000`), `API_EXTRACT_BENCHMARK_ROW_BYTES` (`256`),
`API_EXTRACT_BENCHMARK_LIMIT` (`100`), `API_EXTRACT_BENCHMARK_SERVER_CAP` (the limit),
`API_EXTRACT_BENCHMARK_LATENCY_MS` (`50`), `API_EXTRACT_BENCHMARK_JITTER_MS` (`0`), and
`API_EXTRACT_BENCHMARK_RATE_LIMIT` (`default`, or a number of requests per second, which
also sets the burst). For example, the following command times 1,000 offset pages at
100 ms with the default rate limit:

```bash
API_EXTRACT_BENCHMARK=1 API_EXTRACT_BENCHMARK_SUITE=custom \
  API_EXTRACT_BENCHMARK_PAGINATION=offset API_EXTRACT_BENCHMARK_ROWS=100000 \
  API_EXTRACT_BENCHMARK_LATENCY_MS=100 \
  pnpm --filter @bobsled-inc/dogsled exec vitest run \
  --config vitest.integration.config.ts tests/integration/api-extract.bench.test.ts
```

On the machine in [Results](#results), one sample of each suite took about this long:
`quick` 35 seconds, `full` 8 minutes, `pages` 5 seconds, and `capped` 1 second. Most of
`full` is `request-bound-full`, which waits on the API for 7.5 minutes.

To compare two versions, copy `tests/integration/api-extract.bench.test.ts` and
`tests/integration/helpers/paged-api.ts` into a worktree of the other version, build it,
and run the same command there.

## Results

Measured at `2986459` on a developer laptop (Apple silicon, macOS) with Node.js 24.20.0.
Other programs, including file indexing and endpoint security software, were running, so
times are indicative. Wall times are medians of three samples, except for the `full`
suite, which ran once. Request and row counts are deterministic.

The following table shows throughput:

| Scenario             |  Pages |      Rows | MB served | Wall ms | Server ms | Outside HTTP ms | `extract_ms` | `load_ms` | `api_calls` | Pages/s | Rows/s | MB/s |
| -------------------- | -----: | --------: | --------: | ------: | --------: | --------------: | -----------: | --------: | ----------: | ------: | -----: | ---: |
| `request-bound`      |    301 |    30,000 |       7.7 |  17,201 |    15,549 |     1,653 (10%) |       16,496 |         0 |         301 |    17.5 |  1,744 | 0.45 |
| `loader-bound`       |    200 |   200,000 |     102.6 |   5,653 |       299 |     5,354 (95%) |        4,892 |         0 |         200 |    35.4 | 35,379 | 18.2 |
| `default-rate-limit` |    100 |    10,000 |       2.6 |   8,780 |        49 |     8,731 (99%) |        8,008 |         0 |         100 |    11.4 |  1,139 | 0.29 |
| `request-bound-full` |  2,000 |   200,000 |      51.5 | 462,618 |   453,261 |      9,357 (2%) |      461,311 |         0 |       2,000 |     4.3 |    432 | 0.11 |
| `loader-bound-full`  |  1,000 | 1,000,000 |     513.0 |  25,563 |     1,512 |    24,050 (94%) |       24,656 |         0 |       1,000 |    39.1 | 39,119 | 20.1 |
| `page-count`         | 10,500 |   105,000 |      13.9 |   4,489 |       347 |     4,142 (92%) |        3,821 |         0 |      10,500 |   2,339 | 23,391 | 3.09 |

The following table splits the time outside HTTP and shows the CPU time of each stage
process. Steady is the median gap between a response and the next request, times the
number of gaps:

| Scenario             | Startup ms | Steady ms (per page) | Stalls ms | Tail ms | Overlapped ms | Headroom ms | CPU extract / load ms |
| -------------------- | ---------: | -------------------: | --------: | ------: | ------------: | ----------: | --------------------: |
| `request-bound`      |        591 |            935 (3.3) |         0 |     127 |        15,549 |       1,653 |         2,075 / 1,480 |
| `loader-bound`       |        596 |          1,048 (5.3) |     3,528 |     182 |         5,354 |         299 |         2,162 / 5,037 |
| `default-rate-limit` |        598 |         7,945 (99.3) |         0 |     188 |         8,731 |          49 |           1,255 / 740 |
| `request-bound-full` |      1,080 |          8,032 (4.1) |         0 |     244 |       453,261 |       9,357 |         9,815 / 7,473 |
| `loader-bound-full`  |        735 |          4,737 (4.7) |    18,387 |     191 |        24,050 |       1,512 |        6,113 / 23,633 |
| `page-count`         |        574 |         1,651 (0.16) |     1,811 |     106 |         4,142 |         347 |         3,155 / 3,003 |

With `API_EXTRACT_BENCHMARK_LOAD=discard`, `loader-bound` took 1,888 ms instead of
5,653 ms: steady gaps of 968 ms, stalls of 55 ms, and 105,943 rows per second.
`request-bound` and `default-rate-limit` took about as long as with the loader. One
earlier single run of `loader-bound` took 17,702 ms, almost all of it in stalls, so
loader-bound times vary more than the others.

### 2026-12-03: the loader reads on while it writes a file

The loader now converts and writes one file while it reads the next buffer, and it writes
its temporary JSON Lines file in chunks of about 1 MiB instead of one write per record.
Before the change, one flush of 10,000 rows of 512 bytes spent 157 ms writing the temporary
file, 8 ms converting it to Parquet, and under 1 ms publishing it locally. Chunked writes
take about 10 ms.

The following table shows medians of three samples before and after the change, on a
developer laptop (Apple silicon, macOS) with Node.js 24.20.0 and other programs running.
`loader-bound-full` ran as the `custom` scenario with the same settings:

| Scenario            | Wall ms before | Wall ms after | Stalls ms before | Stalls ms after | Loader CPU ms before | Loader CPU ms after |
| ------------------- | -------------: | ------------: | ---------------: | --------------: | -------------------: | ------------------: |
| `loader-bound`      |          7,496 |         2,451 |      4,931 (66%) |        168 (7%) |                6,446 |               1,906 |
| `loader-bound-full` |         26,898 |        10,249 |     18,990 (71%) |        842 (8%) |               24,412 |               8,114 |

The longest gap between a response and the next request fell from 472 ms to 20 ms in
`loader-bound`. In five back-to-back samples of `loader-bound`, the median run took 3,306 ms
with the loader and 3,484 ms with a loader that drops its input, so extraction, not the
loader, now sets the pace of these runs.

### Every page of a long listing

`page-count` read all 10,500 pages and loaded all 105,000 rows, one request at a time.
The Resource doesn't stop at 10,000 pages.

### Offset paging against a capped server

`capped-offset` requests `limit=1000` from a server that returns at most 500 rows. The run
succeeded after two requests and loaded 1,000 of the 5,000 rows:

- The first request, at `offset=0`, returned rows 0–499.
- The extractor moved the offset by the requested limit, to 1,000, and the second
  request returned rows 1,000–1,499.
- The second page was shorter than the limit, so the listing ended.

Rows 500–999 and 1,500–4,999 were never requested. Pull request #176 moves the offset by
the rows that each page returned. With its extractor changes applied, the same scenario
made 11 requests and loaded all 5,000 rows. The scenario doesn't fail on missing rows, so
it runs on both versions.

## Where the time goes

The following points are measured:

- **Extraction reads one page at a time.** No scenario had more than one request in
  flight, so wall time is close to the sum of the server's time and the client's time.
- **Request-bound runs spend 90–98% of their time waiting on the API.** At 50 ms a page,
  the client added 3.3 ms of steady work per page of 100 rows and about 0.6 seconds to
  start. At 200–250 ms a page, the time outside HTTP fell to 2%.
- **Loader-bound runs spend most of their time in stalls.** At 0 ms latency, 62% of
  `loader-bound` and 72% of `loader-bound-full` was pauses of about 180 ms between
  requests, one for each loader flush. The loader flushes every 10,000 records by
  default (the loader's `--buffer-size`, a pipeline's `buffer_size`). With a loader that
  drops its input, the stalls disappear and the same listing runs three times as fast.
  DuckDB's conversion to Parquet took 138 ms in all 20 flushes together.
- **Without `rate_limit`, the default rate limit sets the pace.** At the measured default of
  10 requests per second after a burst of 20, `default-rate-limit` read 11.4 pages per
  second and spent 99% of its time outside HTTP, with a median of 99 ms between a response
  and the next request; the API answered in under 1 ms.
- **Fully overlapped fetching saves little in these runs.** `overlappedMs` equals the
  larger of the two sides, so the headroom equals the smaller side: 10% of
  `request-bound`, 2% of `request-bound-full`, and 5–6% of the loader-bound runs. Part of
  that headroom is startup and tail, which no fetching strategy overlaps.

The following points are inferences from the measurements and the code:

- The stalls come from how the loader writes its buffer. `RecordBuffer.flush()` in
  `packages/loader/src/runtime/record-buffer.ts` writes the buffered records to a
  temporary JSON Lines file with one awaited write per record, and the loader reads no
  input meanwhile, so the pipe fills and the extractor waits. In a CPU profile of one
  `loader-bound` run, those writes took about three quarters of the loader's main-thread
  time in `flush()`. Per-record file writes also make the stalls sensitive to other
  activity on the disk, which fits the variance between runs.
- Reading ahead one page can hide at most the steady gap, a few milliseconds a page.
  For a request-bound API, more throughput needs several requests in flight. For a fast
  API, it needs a loader that keeps reading while it flushes.
- S3 and GCS run the same file loader, so they likely stall the same way and add upload
  time to every flush.

## Limitations

- The API is on loopback, so a request costs no network time beyond the set latency, and
  the server builds each page in the test process.
- The benchmark measures one Resource, one destination, and no embedding stage.
- In this repository the stage processes start from TypeScript sources, so startup can
  differ from an installed package.
- CPU time counts every thread of a stage process, including DuckDB and file I/O threads.
