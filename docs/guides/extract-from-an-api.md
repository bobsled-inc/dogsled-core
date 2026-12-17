# Extract from an API

In this guide, you write an integration for a REST API that the integration library
doesn't include, with authentication, pagination, and incremental loads. The examples
use a fictional help-desk API at `https://api.example.com/v1` that returns tickets.

If the API is in the integration library, start from that integration instead. For more
information, see [Use library integrations](use-library-integrations.md).

## Before you begin

- Install Dogsled. The commands in this guide are written as `dogsled`. If you installed
  Dogsled in a project folder, as [Get started](../getting-started.md) does, run them as
  `npx dogsled`.
- Get a token for the API that you want to read.

## Optional: Scaffold the files

To start from commented example files, run `dogsled extract init`. It writes
`extractor.yml`, an integration, and one example resource, and it adds `.extractor/` and
`output/` to `.gitignore`. It doesn't replace files that already exist.

This guide replaces the scaffolded integration and doesn't use the example `items`
resource. To scaffold the files and remove that resource, run the following commands:

```bash
dogsled extract init . --integration helpdesk
rm resources/helpdesk/items.yml
```

## Describe the API

The integration holds the settings that all requests share: the base URL,
authentication, headers, retries, and rate limits.

Create `integrations/helpdesk.yml`:

```yaml
spec_version: '1'
type: integration
name: helpdesk
description: Fictional help-desk API
auth_env_vars: [HELPDESK_TOKEN]
transport:
  type: http
  base_url: https://api.example.com/v1
  auth:
    type: bearer
    token: ${{ env.HELPDESK_TOKEN }}
  headers:
    Accept: application/json
  timeout_ms: 30000
  retry:
    retry_on: [429, 503]
    max_retries: 3
    backoff: exponential
    retry_after_header: true
  rate_limit:
    requests_per_second: 10
    burst: 20
```

`${{ env.HELPDESK_TOKEN }}` reads the token from an environment variable when Dogsled
sends a request. List every variable that the integration reads in `auth_env_vars`. The
token stays out of your files, and Dogsled keeps it out of its output, logs, and state
files.

`rate_limit` caps how fast the integration sends requests: `requests_per_second` is the
steady rate, and `burst` is the most requests that it sends at once after a quiet
period. Without `rate_limit`, an HTTP integration sends up to 50 requests per second,
with bursts of up to 100. Set a lower rate for an API that documents a lower limit. When
the API answers HTTP 429, Dogsled waits as long as its `Retry-After` header asks and
sends the request again. For more information, see
[Timeouts and retries](#timeouts-and-retries).

## Describe a resource

A resource is one endpoint that becomes one table. The `tickets` resource reads
`GET /tickets`, which returns a page of tickets under `data` and the number of pages
under `meta.total_pages`:

```json
{
  "data": [
    { "id": 1, "subject": "Ticket 1", "status": "open", "updated_at": "2026-01-01T00:00:00.000Z" }
  ],
  "meta": { "page": 1, "total_pages": 3 }
}
```

Create `resources/helpdesk/tickets.yml`:

```yaml
spec_version: '1'
type: resource
name: tickets
integration: helpdesk
description: Support tickets, oldest change first
input: {}
api:
  endpoint: /tickets
  method: GET
  query_params:
    per_page: '3'
output:
  id: { type: integer, path: $.id }
  subject: { type: string, path: $.subject }
  status: { type: string, path: $.status }
  updated_at: { type: timestamp, path: $.updated_at }
extract:
  record_path: $.data
  pagination:
    type: page_number
    page_param: page
    total_pages_path: $.meta.total_pages
  incremental:
    cursor_field: updated_at
    cursor_param: updated_since
  table:
    primary_key: [id]
```

The resource uses the following fields:

- `query_params`: the query parameters to send. The values are strings, so quote
  numbers.
- `record_path`: the list of records in each response.
- `output`: the columns. Each column maps a JSONPath inside one record to a type:
  `string`, `integer`, `number`, `boolean`, `timestamp`, `array`, or `object`.
- `pagination`: how Dogsled asks for the next page. Here it sends `page=1`, `page=2`,
  and so on, until it reaches `meta.total_pages`.
- `incremental`: how later runs ask only for changes. Dogsled saves the highest
  `updated_at` value that it has read and sends it as `updated_since`.
- `primary_key`: the key that lets the loader merge changed rows instead of appending
  duplicates.

## Validate and test

To check the files and confirm that every environment variable that they read is set,
run the following commands:

```bash
export HELPDESK_TOKEN=API_TOKEN
dogsled extract validate helpdesk --check-env
```

Replace `API_TOKEN` with your API token.

To call the API with your credentials and read the first page of each resource, run
`dogsled extract scaffold-test`. A passing test confirms that authentication and
`record_path` work before you run a full extraction:

```bash
dogsled extract scaffold-test helpdesk --log-format pretty
```

The output is similar to the following:

```text
ℹ Testing helpdesk
ℹ   ✓ tickets   200 (3 records)
ℹ
  Result: 1 passed of 1 resources
```

## Extract and load the tickets

`--advance-state` saves the incremental cursor after the extraction succeeds. To extract
the tickets, load them into DuckDB, and query the result, run the following commands:

```bash
dogsled extract run --integration helpdesk tickets --advance-state --quiet \
  | dogsled load run --dest duckdb --db-path helpdesk.duckdb
dogsled query "SELECT id, status, updated_at FROM tickets ORDER BY id" --db-path helpdesk.duckdb
```

The output is similar to the following:

```text
[loader] tickets: strategy=merge
[loader] tickets: loaded 7 rows
...
id	status	updated_at
1	open	2026-01-01T00:00:00.000Z
2	closed	2026-01-02T00:00:00.000Z
...
7	open	2026-01-07T00:00:00.000Z
```

The resource has an incremental cursor and a primary key, so the loader uses the `merge`
strategy: when a row's key already exists, the loader updates that row instead of adding
a duplicate.

## Load only what changed

Dogsled saves the cursor in `.extractor/state.json`. To see it, run the following
command:

```bash
cat .extractor/state.json
```

The output is similar to the following:

```text
...
"cursor_value": "2026-01-07T00:00:00.000Z",
...
```

The next run sends `updated_since=2026-01-07T00:00:00.000Z`, so the API returns only the
tickets that changed after that time. In this example, ticket 1 was closed and ticket 8
was opened. To load the changes and count the tickets, run the following commands:

```bash
dogsled extract run --integration helpdesk tickets --advance-state --quiet \
  | dogsled load run --dest duckdb --db-path helpdesk.duckdb
dogsled query "SELECT count(*) AS tickets, count(*) FILTER (WHERE status = 'open') AS open FROM tickets" \
  --db-path helpdesk.duckdb
```

The output is similar to the following:

```text
[loader] tickets: loaded 2 rows
...
tickets	open
8	3
```

Without `--advance-state`, `extract run` reads from the saved cursor but doesn't move
it, which is useful for previews. A run with `--limit` never saves state.

`--advance-state` saves the cursor even if the load that follows fails. To save the
cursor only after a successful load, capture the extraction to a file, load the file,
and then commit the state from the same file:

```bash
dogsled extract run --integration helpdesk tickets --quiet > capture.jsonl
dogsled load run --dest duckdb --db-path helpdesk.duckdb < capture.jsonl
dogsled extract commit-state --integration helpdesk --capture-file capture.jsonl
```

To start again from the beginning, add `--full-refresh` to `extract run`. To keep state
somewhere other than the local file, such as a shared HTTPS endpoint, pass
`--state-backend` or set `DOGSLED_STATE_BACKEND`. For more information, see
[Keep state between runs](run-in-production.md#keep-state-between-runs).

## Authentication types

Set `transport.auth.type` to one of the values in the following table. Put every secret
in an environment variable, and read it with `${{ env.NAME }}`.

| Type                                           | Fields                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `none`                                         | None.                                                                                                     |
| `bearer`                                       | `token`                                                                                                   |
| `api-key`                                      | `key`, and `header` or `query_param`                                                                      |
| `basic`                                        | `username`, `password`                                                                                    |
| `oauth2` with `grant_type: client_credentials` | `token_url` (HTTPS), `client_id`, `client_secret`, optional `scopes` and `resource` (HTTPS)               |
| `oauth2` with `grant_type: authorization_code` | `token_url` (HTTPS), `client_id`, `client_secret`, `refresh_token`, optional `scopes` and `token_prefix`  |
| `custom-token`                                 | `token_url` (HTTPS), optional `token_request`, `token_response_path`, `token_prefix`, `token_ttl_seconds` |
| `aws-sigv4`                                    | `region`, `service`, `access_key_id`, `secret_access_key`, optional `session_token`                       |

Dogsled retries a `custom-token` or `oauth2` token request that gets HTTP 429, 500, 502,
503, or 504 for up to 30 seconds, with the transport's `retry` backoff and `Retry-After`
handling. An `oauth2` refresh with `grant_type: authorization_code` is retried only after
429 or 503, because the token endpoint may already have replaced the refresh token. A
token endpoint that answers 400, 401, or 403 fails immediately with an authentication
error. Any other failed token request keeps its HTTP status, and a 429 or 5xx status
stays retryable.

## Timeouts and retries

Dogsled sends a read request again, such as a request for a page of a resource, when an
attempt has one of the following results:

- The attempt times out.
- The attempt loses its connection before or while it reads the response: a refusal
  (`ECONNREFUSED`), a reset (`ECONNRESET`), a broken pipe (`EPIPE`), a timeout
  (`ETIMEDOUT`, or a connect, headers, or body timeout from the HTTP client), or "other
  side closed" (`UND_ERR_SOCKET`).
- The attempt gets HTTP 429, 502, 503, or 504.

`timeout_ms` is the time that one attempt gets, from sending the request to reading the
last byte of the response. The default is 30 seconds. Each retry starts a new clock, so
a slow page near the limit costs one attempt, not the run.

By default, Dogsled makes up to five attempts at a read, including a lookup or a live
query, so a read can take up to five times `timeout_ms`, plus the waits between them.
Under `retry`, `max_retries` (0 to 10) sets the number of retries after the first
attempt, and `0` turns retries off. `retry_on` replaces the list of statuses that
Dogsled retries.

Any other status ends the request, with two exceptions. When the integration uses
authentication, a 401 response makes Dogsled get fresh credentials and send the request
one more time. Dogsled also follows up to five redirects to the same origin. A request
also ends without a retry when it reaches a size limit, when the response isn't valid
JSON, on a TLS or HTTP parser error, or when Dogsled refuses to send it, such as a
request to a private host name, because another attempt fails the same way.
Canceling a run stops it immediately and never retries.

The wait before a retry is the value of the `Retry-After` header, up to 5 minutes, when
the API sends one and `retry_after_header` isn't `false`. Otherwise,
`backoff: exponential` waits a random time of up to 1 second after the first failure, up
to 2 seconds after the second, then up to 4 and 8 seconds, and never more than 30
seconds. `backoff: fixed` waits 1 second.

During `extract run` and `extract topup`, each retry of a page request writes a warning
to the run log. The warning is a `LOG` message with `level: warn`,
`event: http.request_retry`, and the attributes `resource`, `attempt`, `max_attempts`,
`reason` (`timeout`, `connection`, `response_body`, or `http_status`), `detail`,
`wait_ms`, and, when the API answered, `status`. Lookups, live queries, health checks,
and discovery retry without this warning. After the last attempt, the run fails with an
error that says how many attempts ran and why the last one failed.

Actions and activation syncs change data, so they retry differently. For them,
`timeout_ms` is one deadline for the request and its waits. The client retries HTTP 429
and 503, or the statuses in `retry_on`, and any error before a response, up to three
times by default. An activation sync also retries on its own, as its `error_handling`
setting specifies. For more information about actions and syncs, see
[Send data to other systems](syncs-and-actions.md).

## Rate limits

`rate_limit` sets how fast Dogsled sends requests to the API. It applies to every
request of the integration, including retries and the requests of every resource that
a run reads. It has the following fields:

- `requests_per_second`: the steady rate.
- `burst`: the most requests that Dogsled sends at once after a quiet period.
- `max_in_flight`: optional. The most page requests that one `offset` or `page_number`
  listing keeps in flight, from 1 to 16. The default is 1, which reads one page at a
  time. For more information, see [Parallel page requests](#parallel-page-requests).

## Pagination types

Set `extract.pagination.type` to one of the following values:

| Type          | How it gets the next page                          | Fields                                                                          |
| ------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `none`        | One request.                                       | None.                                                                           |
| `link_header` | Follows the `Link: <…>; rel="next"` header.        | None.                                                                           |
| `cursor`      | Sends the cursor from the response as a parameter. | `cursor_path`, `cursor_param`                                                   |
| `offset`      | Increments an offset.                              | `offset_param`, `limit_param`, `total_path` (all optional)                      |
| `page_number` | Increments a page number.                          | `page_param`, `per_page_param`, `total_pages_path`, `start_page` (all optional) |
| `next_url`    | Requests the URL found in the response.            | `next_url_path`                                                                 |

An `offset` listing moves the offset by the number of items that each page returned,
not by the limit that it asked for. An API that returns fewer items than the limit,
such as one with a lower maximum page size, is still read in full. The listing ends at
an empty page, when the offset reaches the `total_path` count, or at a page that is
shorter than an earlier page. When `record_path` can select only part of a page, such as a
filter, the offset moves by the limit instead, and the listing ends at a page with fewer
records than the limit. An offset listing fails after 10,000 consecutive pages without
records.

A `page_number` listing ends at a page without records or after the page count at
`total_pages_path`. With `total_pages_path`, it reads every page up to that count,
whatever their length. Without it, a listing that sets `per_page_param` also ends at a
page that is shorter than both the page size that it asked for and an earlier page. The
first page sets the length that later pages are measured against, so an API whose
maximum page size is lower than the page size that the listing asks for is still read in
full. A listing that reads one page at a time and has neither `per_page_param` nor
`total_pages_path` reads until a page without records. When `record_path` can select only
part of a page, a `page_number` listing ends at a page with fewer records than the page
size that it asked for. Page numbers count pages of one size, so a `page_number` listing
asks for the same page size on every page. With `--limit`, it leaves out the records of
the last page that are past the limit.

Some APIs answer every page number past the end with their last page. When that page
is as long as the pages before it, nothing in it ends the listing, and neither does a
`total_pages_path` that holds another count, such as the number of items. A
`page_number` listing fails when it would read on after 10 identical pages in a row with
fewer records than the page size that it asked for. A listing that ends at the tenth such
page, at `total_pages_path` or at the `--limit` count, doesn't fail. Pages that hold the
full page size never count toward this limit. For an API that repeats its last page, set `total_pages_path` to the page count
that it reports. If the repeated pages are real data, set the page size that the listing
asks for to the API's maximum page size.

This limit doesn't catch an API that repeats its last page with different records each
time, such as a timestamp in each record, when that page is as long as the longest page
before it. Without a page count, such a listing doesn't end. Set `total_pages_path` to the
page count that the API reports.

Model Context Protocol (MCP) resources use their own pagination types. `mcp_offset`
moves its offset the same way, and `mcp_page_number`, which asks for `per_page_value`
items a page, ends a listing the same way as `page_number`. For more information, see
[Extract from MCP servers](extract-from-mcp.md).

### Parallel page requests

A listing requests one page at a time by default, so an API that takes 200 ms to answer
each page serves at most five pages per second. An `offset` or `page_number` listing
can request the pages that follow before the current page arrives. To let each listing
keep up to four page requests in flight, set `max_in_flight` in the integration:

```yaml
transport:
  type: http
  base_url: https://api.example.com/v1
  rate_limit:
    requests_per_second: 20
    burst: 20
    max_in_flight: 4
```

The rate limit still applies to every request, so raise `requests_per_second` and
`burst` with `max_in_flight`. In this example, four requests in flight at 200 ms each
reach 20 requests per second.

Parallel reading needs a `record_path` that names the whole page, such as `$.items` or
`$.items[*]`; with a filter or a slice, a listing reads one page at a time.

Dogsled reads the first page alone. An `offset` listing then requests offsets one
first-page length apart, and a `page_number` listing requests the next page numbers.
Dogsled emits the pages in order and cancels the requests that it sent past the page
where the listing ends. The following rules keep the records and the saved state the
same as when Dogsled reads one page at a time:

- An `offset` listing never requests an offset at or past the `total_path` count. When
  a page that doesn't end the listing holds a different number of items than the first
  page, the offsets that Dogsled requested ahead no longer start where the API's pages
  start. Dogsled drops those requests and reads the rest of the listing one page at a
  time.
- A `page_number` listing never requests a page after `total_pages_path`.

Without `total_pages_path`, a `page_number` listing with more than one request in flight
also ends at a page that is shorter than the longest page before it, even without
`per_page_param`. This rule stops a listing on an API that answers every page number
past the end with its last page, when that page is short. With `total_pages_path`, the
listing reads every page up to that total instead. On an API that can return a short page
before the end and has no page total, keep `max_in_flight` at 1 and leave out
`per_page_param`.

When a listing ends, or when `--limit` stops a run, up to `max_in_flight` minus 1 of
the requests that the listing sent ahead go unused. `cursor`, `link_header`, and
`next_url` listings learn each request from the previous response, so they always read
one page at a time. MCP transports don't accept `max_in_flight`.

## Incremental strategies

The `incremental` block in the `tickets` resource uses the default `cursor` strategy,
which sends the saved cursor value as `cursor_param`. For every cursor setting, see the
[incremental cursors reference](../../packages/extractor/docs/incremental-cursors-reference.md).
The following strategies are also available:

- `filter` and `server_filter`: send the saved cursor through `since_argument` or
  `filter_argument`, one of which is required, and an upper bound through
  `until_argument`. `value_format` sets the format of the values: `iso8601` (the
  default), `date`, `unix_seconds`, or `unix_milliseconds`. `lookback_seconds` also
  reads a period before the saved cursor. When there's no saved cursor,
  `initial_lookback_seconds` is required and sets how far back the run starts.
  `window_size_seconds` splits the range into fixed-size windows and requires
  `until_argument`.
- `full_refresh`: reads everything on every run.

## Other extract commands

The following commands help you build and check an integration:

- `dogsled extract discover helpdesk` lists the resources of an integration. It also
  calls the API, unless you pass `--no-check-api`.
- `dogsled extract health-check helpdesk` requests the first page of one resource.
- `dogsled extract lookup --integration helpdesk --resource RESOURCE --input id=42`
  fetches the record with ID 42 from `RESOURCE`, a resource that defines a `lookup`
  operation.
- `dogsled extract topup --integration helpdesk --resource tickets --since 2026-01-01T00:00:00Z`
  extracts a cursor range without moving the saved state. A relative value, such as
  `2d`, works when the resource's `incremental` block sets `cursor_type: timestamp`.
- `dogsled extract verify helpdesk` runs quality checks on the integration, such as
  whether `auth_env_vars` declares every variable that the integration reads and whether
  `meta.yml` has an HTTPS documentation link. When `meta.yml` or `--openapi` names an
  OpenAPI document, the command also compares the resources with that document, which
  it can fetch over the network.

For every flag, see the [CLI reference](../reference/cli.md#dogsled-extract). For every
resource field, see [Project files](../reference/project-files.md#resources).

## What's next

- [Load data](load-data.md): load the tickets into PostgreSQL, Snowflake, BigQuery, or
  another destination.
- [Run pipelines](run-pipelines.md): run the extraction from `dogsled.yml`.
- [Run in production](run-in-production.md): schedule incremental runs and keep their
  state.
- [Use library integrations](use-library-integrations.md): start from one of 83
  ready-made integrations.
