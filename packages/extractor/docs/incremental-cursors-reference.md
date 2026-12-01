## Incremental sync (cursors)

By default, a resource does a full refresh on every run. To pull only new or changed
records, add an `extract.incremental` block. Dogsled saves a bookmark for each stream as
a `STATE` protocol message. On the next run, it uses the bookmark to ask the API for only
the rows after the last cursor value.

The examples show the fields of a resource. For a complete resource file in a project, see
[Extract from an API](../../../docs/guides/extract-from-an-api.md).

The following rules apply to every strategy:

- Put `incremental` in the `extract:` block of the resource. A top-level `incremental:`
  block also works, but you can't use both. Prefer `extract.incremental`, because the
  `cursor_field` of the `SCHEMA` message and the `dogsled extract topup` command honor
  only that placement.
- `cursor_field` must be one of the declared `output` fields. Dogsled tracks its value as
  the high-water mark.
- After a run, the bookmark advances to the largest `cursor_field` value that Dogsled saw,
  and Dogsled emits it as a `STATE` message
  (`{ cursor_field, cursor_type, cursor_value }`). A run saves the bookmark only when you
  pass `--advance-state`, and pipelines pass it for you. A run with `--limit` is a
  preview. It never saves state, even with `--advance-state`.
- When a resource has `extract.incremental` and `extract.table.primary_key`, the `SCHEMA`
  message sets the load strategy to `merge`, which upserts rows, and carries
  `cursor_field`. Without a primary key, the load strategy is `append`. An explicit
  `extract.table.load_strategy` takes precedence, and `--full-refresh` forces
  `full_refresh`.

Choose one of four strategies with the `strategy` field:

| Strategy        | Use it when                                                          |
| --------------- | -------------------------------------------------------------------- |
| `cursor`        | The API echoes back one replay parameter, such as `?since=`.         |
| `filter`        | You must send explicit window bounds, since and until, on each call. |
| `server_filter` | The resource already declares a `query:` filter surface.             |
| `full_refresh`  | The API has no server-side filter, but you still want upserts.       |

### The `cursor` strategy

`cursor` is the default strategy, and it works only with HTTP resources. Dogsled sends
the saved cursor value back as the request parameter that `cursor_param` names, so the
API returns only newer rows.

| Field          | Required | Meaning                                                                                                                              |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `cursor_field` | Yes      | The output field that Dogsled tracks as the high-water mark.                                                                         |
| `cursor_param` | Yes      | The request parameter that carries the saved cursor value.                                                                           |
| `cursor_type`  | No       | `timestamp`, `integer`, `number`, or `string`. Dogsled infers it if you omit it. `lsn` is also valid for PostgreSQL change tracking. |

Dogsled routes `cursor_param` automatically. It becomes a query string parameter for a
`GET` endpoint, and a request body field for a `POST` endpoint that declares a
`request_body`. Use a dotted name such as `filter.since` to target a nested body field.
You don't need to declare the parameter in `query_params` too.

```yaml
type: resource
name: issues
description: Repository issues, fetched incrementally by update time.
api:
  endpoint: /repos/{owner}/{repo}/issues
  method: GET
  query_params:
    state: all
    per_page: ${{ input.per_page }}
input:
  per_page: { type: integer, default: 100, minimum: 1, maximum: 100 }
output:
  id: { type: integer, path: $.id }
  title: { type: string, path: $.title }
  updated_at: { type: timestamp, path: $.updated_at }
extract:
  record_path: $
  pagination: { type: page_number, page_param: page }
  incremental:
    strategy: cursor # optional — `cursor` is the default when omitted
    cursor_field: updated_at # must appear in output:
    cursor_param: since # the API returns rows updated after this value
    cursor_type: timestamp
  table:
    primary_key: [id]
```

The first run has no bookmark. It fetches everything and records the largest
`updated_at`. Each later run sends `?since=BOOKMARK` and advances the bookmark.

For a `POST` query endpoint, `cursor_param` lands in the request body instead of the
query string. A dotted name nests it. This is the shape for endpoints such as
`POST /runs/query`:

```yaml
type: resource
name: runs
description: Workflow runs, fetched incrementally by start time.
api:
  endpoint: /runs/query
  method: POST
  request_body:
    session_id: ${{ input.session_id }}
input:
  session_id: { type: string }
output:
  id: { type: string, path: $.id }
  start_time: { type: timestamp, path: $.start_time }
extract:
  record_path: $.runs
  incremental:
    strategy: cursor
    cursor_field: start_time
    cursor_param: filter.start_time # nests into request_body.filter.start_time
  table:
    primary_key: [id]
```

### The `filter` strategy

The `filter` strategy sends client-driven time windows, and it works with HTTP and Model
Context Protocol (MCP) resources. Use it when the cursor must be an explicit time range,
or when you want bounded backfill windows. The `since_argument`, `until_argument`, and
`filter_argument` fields are the names of the request parameters that receive the window
bounds. Dogsled sets them directly on each request: query string parameters for `GET`,
body fields for a `POST` with `request_body`, and tool arguments for MCP. You don't need
to wire them through `${{ input.NAME }}`.

| Field                      | Required | Meaning                                                              |
| -------------------------- | -------- | -------------------------------------------------------------------- |
| `cursor_field`             | Yes      | The output field that Dogsled tracks as the high-water mark.         |
| `since_argument`           | Yes\*    | The request parameter that receives the window start.                |
| `filter_argument`          | Yes\*    | An alias for `since_argument`, for filters with a single bound.      |
| `until_argument`           | No       | The request parameter that receives the window end.                  |
| `value_format`             | No       | `iso8601` (default), `date`, `unix_seconds`, or `unix_milliseconds`. |
| `initial_lookback_seconds` | No\*\*   | How far back the first run reaches, when there is no bookmark yet.   |
| `lookback_seconds`         | No       | A safety margin: each run fetches this far before the bookmark.      |
| `window_size_seconds`      | No       | Splits the range into fixed chunks. Requires `until_argument`.       |
| `cursor_type`              | No       | The cursor data type. Dogsled infers it if you omit it.              |

\* Set exactly one of `since_argument` or `filter_argument`.

\*\* Required the first time a stream runs, when there is no bookmark yet.

```yaml
type: resource
name: events
description: Events fetched in daily time windows.
api:
  endpoint: /events
  method: GET
input: {} # the since/until args below are injected as request params, not declared inputs
output:
  id: { type: string, path: $.id }
  created: { type: timestamp, path: $.created }
extract:
  record_path: $.data
  incremental:
    strategy: filter
    cursor_field: created # an output field
    since_argument: created_after # → ?created_after=<window start>
    until_argument: created_before # → ?created_before=<window end>
    value_format: iso8601
    initial_lookback_seconds: 2592000 # first run reaches back 30 days
    window_size_seconds: 86400 # one request per day
    lookback_seconds: 3600 # 1h overlap to catch late updates
  table:
    primary_key: [id]
```

For a `POST` query endpoint, point the arguments at body fields. Dotted names nest into
`request_body`, for example `since_argument: filter.start_time`.

### The `server_filter` strategy

The `server_filter` strategy works with HTTP and MCP resources. It has the same fields as
`filter`, but Dogsled doesn't send the bounds as raw parameters. It converts the window
to `cursor_field gte SINCE` and `cursor_field lte UNTIL`, and it emits them through the
`query.filters` block of the resource, which reuses its `bind` and `compile` targets. Use
it when the resource already exposes a `query:` filter surface. You must declare
`cursor_field` in `query.filters` with the `gte` operator, and with `lte` when you set
`until_argument`.

```yaml
type: resource
name: events
description: Events fetched via query-filter time windows.
api:
  endpoint: /events
  method: GET
input:
  since: { type: string }
  until: { type: string }
output:
  id: { type: string, path: $.id }
  created: { type: timestamp, path: $.created }
query:
  filters:
    created: # = cursor_field, declared as a query filter
      operators: [gte, lte]
      bind:
        gte: { input: since } # window start binds to input.since
        lte: { input: until } # window end binds to input.until
extract:
  record_path: $.data
  incremental:
    strategy: server_filter
    cursor_field: created
    since_argument: since
    until_argument: until
    value_format: iso8601
    initial_lookback_seconds: 2592000
  table:
    primary_key: [id]
```

For the `bind` and `compile` syntax of `query.filters`, the operators, and the pushdown
modes, use the `extract-pipelines` Built-in Skill.

### The `full_refresh` strategy

The `full_refresh` strategy has no incremental windowing. Every run fetches the full set.
When you pair a `table.primary_key` with `cursor_field`, the loader merges and
deduplicates the rows instead of appending them blindly. Use it when the API has no
usable filter but you still want upsert semantics.

```yaml
type: resource
name: things
description: All things, re-pulled each run and merged on the cursor.
api:
  endpoint: /things
  method: GET
input: {}
output:
  id: { type: string, path: $.id }
  updated_at: { type: timestamp, path: $.updated_at }
extract:
  record_path: $
  incremental:
    strategy: full_refresh
    cursor_field: updated_at # optional; merge/dedupe also needs the primary_key below
  table:
    primary_key: [id]
```

### Transport support

The following table shows which strategies each transport supports:

| Strategy        | HTTP (`api:`) | MCP (`tool:`)                                         |
| --------------- | ------------- | ----------------------------------------------------- |
| `cursor`        | Yes           | No. MCP has no request parameter to carry the cursor. |
| `filter`        | Yes           | Yes. The bounds bind to the tool `arguments`.         |
| `server_filter` | Yes           | Yes                                                   |
| `full_refresh`  | Yes           | Yes                                                   |

On an MCP resource, the `cursor` strategy can't inject its parameter, because a tool call
has no query string. Use `filter` or `server_filter`. The window bounds go to the
`arguments` of the tool.

> [!CAUTION]
> Nothing rejects `strategy: cursor` on a `tool:` resource. `dogsled extract validate` and
> `dogsled extract verify` both pass, and then every run does a full refresh, because
> Dogsled never injects the cursor. On MCP, always use `filter` or `server_filter`.

### Top up a range

To fetch a range of cursor values outside the normal incremental window, use
`dogsled extract topup`. The `--since` and `--until` options accept an ISO 8601 timestamp.
For a `timestamp` cursor, they also accept a relative duration, such as `30m`, `2h`, or
`1d`. For an `integer`, `number`, or `string` cursor, pass a literal value.

### Names that look related

Two other features have similar names, but they work differently:

- `pagination.type: cursor` is a pagination strategy. It walks the pages of a single run.
  `incremental.strategy: cursor` resumes across runs. They share a word and nothing else.
- The `query:` block declares filters that callers use for ad-hoc queries.
  `extract.incremental` controls the state windows of the extractor. `server_filter` is
  the one place where the two connect.

### Verify the incremental setup

Each step proves something different, and only two real runs prove that a run resumes.
To verify a resource, run the following commands:

```bash
dogsled extract validate SOURCE_NAME
dogsled extract verify SOURCE_NAME --mock
# The next two runs need live credentials. They prove that the bookmark advances:
dogsled extract run --integration SOURCE_NAME RESOURCE_NAME --advance-state
dogsled extract run --integration SOURCE_NAME RESOURCE_NAME --advance-state
```

Replace the following:

- `SOURCE_NAME`: the name of the integration or source.
- `RESOURCE_NAME`: the name of the resource.

The `validate` command checks only that the incremental block parses. The `verify --mock`
command runs one pass from an empty state. It confirms that the cursor and filter
parameters shape the request correctly, but it can't prove that a second run resumes. The
first real run does a full fetch and saves the bookmark, and the second run resumes from
the bookmark.
