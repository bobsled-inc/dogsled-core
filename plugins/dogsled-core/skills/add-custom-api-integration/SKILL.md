---
name: add-custom-api-integration
description: Author a generic custom_api source for any REST/GraphQL API purely
  in YAML — inline transport (base_url + auth), one declarative resource per
  endpoint, then validate/verify/extract. Use when the API isn't in the bundled
  catalog.
---

# Add a custom API integration (`custom_api`)

Use this when a user wants to pull from a REST or GraphQL API that Dogsled does
**not** ship a bundled connector for. A `custom_api` source is **fully
self-describing**: you author a `source.yml` with an inline transport
(`base_url` + `auth`) and one declarative resource per endpoint. There is **no
per-connector code module** and **no catalog entry required** — the YAML runs
directly against the generic HTTP/REST/GraphQL extractor.

This skill owns custom API connector construction. Load `extract-pipelines`
for the authoritative contract on pipeline orchestration, filters and exact
operator vocabularies, pushdown, incremental state, validation, and operation.

When to use a different skill:

- The API already has a bundled connector → `explore-integration`.
- You have an OpenAPI spec and want to ship a first-party library integration →
  `add-integration`.
- The source is a warehouse/database → `add-warehouse-source`.
- The source is an MCP server → `mcp-discover`.

## Shape of a `custom_api` source

```text
<source-name>/
  source.yml          # source_type: custom_api, inline transport, auth_env_vars
  meta.yml            # display metadata (auth_setup is optional here)
  resources/
    <endpoint>.yml    # one declarative resource per endpoint
```

### Step 1 — Write `source.yml`

Declare the marker, the env vars the source needs, and a single inline HTTP
transport with `base_url` + `auth`. Auth types: `bearer`, `api-key`, `basic`,
`oauth2`, `aws-sigv4`. Secrets are **always** env-var indirection
(`${{ env.MY_TOKEN }}`) — never raw values.

```yaml
spec_version: '2'
type: source
source_type: custom_api # Dogsled-visible marker
dogsled_source_kind: custom_api # orchestrator/host application marker (Dogsled ignores it)
name: <source-name>
description: <one line>
auth_env_vars: # env vars the transport interpolates
  - <ENV_VAR_NAME>
transports:
  - id: default
    base_url: https://api.example.com
    auth:
      type: api-key # or bearer / basic / oauth2 / aws-sigv4
      header: x-api-key
      key: ${{ env.<ENV_VAR_NAME> }}
    timeout_ms: 30000
    retry:
      retry_on: [429, 500, 502, 503]
      max_retries: 3
      backoff: exponential
      retry_after_header: true
    rate_limit:
      requests_per_second: 10
      burst: 20
    headers:
      Accept: application/json
default_transport: default
```

Bearer auth instead:

```yaml
auth:
  type: bearer
  token: ${{ env.<ENV_VAR_NAME> }}
```

OAuth2 client credentials instead (Dogsled fetches and caches the token):

```yaml
auth:
  type: oauth2
  grant_type: client_credentials
  token_url: https://auth.example.com/oauth/token # HTTPS only
  client_id: ${{ env.<CLIENT_ID_ENV_VAR> }}
  client_secret: ${{ env.<CLIENT_SECRET_ENV_VAR> }}
  scopes: [read] # optional, sent as a space-separated `scope`
  resource: https://api.example.com/ # optional RFC 8707 resource, absolute HTTPS URL
```

Set `resource` only when the authorization server mints an audience-bound token
only for a named resource (RFC 8707 Resource Indicators) and otherwise returns a
token the API rejects. Dogsled sends it as a `resource` form parameter in the
token request; a token is never reused for a different `resource`.

> **SSRF:** `base_url` and every request go through the extractor's public-host
> enforcement — private/loopback/metadata hosts are blocked. The only escape
> hatch is the `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1` process env var, which
> is **not** settable from YAML. `base_url` must be HTTPS.

### Step 2 — Write `meta.yml`

```yaml
display_name: <Human Name>
category: developer-tools # crm | marketing | finance | communication | analytics | cloud-infra | productivity | support | task-management
tags: [<tag>, <tag>]
docs_url: https://docs.example.com
# auth_setup is OPTIONAL for custom_api — env vars are declared in source.yml.
```

### Step 3 — One resource per endpoint

Each resource is declarative: `endpoint`, `method`, optional `query_params` /
`request_body`, `extract.record_path` (JSONPath to the record array), optional
`extract.pagination`, and `output` columns mapped by JSONPath `path`. Reference
inputs with `${{ input.<name> }}`.

```yaml
type: resource
name: <entity>
description: <what this endpoint returns>
api:
  endpoint: /things
  method: GET
  query_params:
    limit: ${{ input.limit }}
    offset: ${{ input.offset }}
input:
  limit: { type: integer, default: 100, minimum: 1, maximum: 100 }
  offset: { type: integer, default: 0, minimum: 0 }
output:
  id: { type: string, path: $.id, description: Unique id }
  name: { type: string, path: $.name }
  created_at: { type: timestamp, path: $.created_at }
extract:
  record_path: $ # $ for a root array, or e.g. $.data
  pagination:
    type: offset # offset | page_number | cursor | link_header | next_url | none
    offset_param: offset
    limit_param: limit
  table:
    primary_key: [id]
```

GraphQL endpoints use `method: POST` with a `request_body` carrying the query,
and `record_path` pointing into `$.data.<field>`.

#### JSONPath dialect (read this before guessing a path)

`output.<field>.path`, `output.<field>.paths`, and `extract.record_path` accept a
**narrow, deterministic** subset of JSONPath. Stay inside it — anything outside is
unspecced and fails **silently** (a zero-match column goes null with no error; a
multi-match returns an array that gets stringified into garbage for scalar fields).

**Supported (use only these):**

- `$` — the whole record
- `$.prop`, `$.a.b.c` — top-level / nested properties
- `$.arr[0]` — positive array index
- `$.data[-1].id` — negative index (from the end)
- property names must match `[A-Za-z_][A-Za-z0-9_]*` (Notion-style keys like
  `heading_1`, `rich_text` qualify)

**Not supported — never use in `path` / `paths` / `record_path`:** wildcards (`$.*`,
`$.a[*]`), recursive descent (`$..x`), quoted/bracket keys (`$['a-b']`), hyphenated
keys (`$.a-b`), filters (`$.a[?(@.x)]`), slices (`$.a[0:2]`), unions (`$.a[0,1]`).

For the full rationale and the failure modes, see the canonical reference:
`.agents/skills/extractor-query-authoring/SKILL.md` ("JSONPath dialect" section).

#### Retaining parent keys in `for_each` children

When an endpoint is called once per parent and its response omits the parent key,
declare the key in the child's `output` and source it from the parent's mapped
output:

```yaml
input:
  project_id: { type: integer, required: true }
output:
  id: { type: string, path: $.id }
  project_id:
    type: integer
    from: { resource: projects, path: $.id }
extract:
  for_each:
    resource: projects
    field: id
    input: project_id
  record_path: $.results
  table:
    primary_key: [project_id, id]
```

`from.resource` must be the immediate parent or a proven ancestor in the same
fan-out chain. The path is evaluated against that resource's declared, mapped
`output`, never its raw response, inputs, request headers, auth, or environment.
The child type must match the referenced output type, `from` cannot be combined
with `path` or `paths`, and nested paths require declared `properties`/`items` at
every traversed segment. Dogsled does not modify primary keys automatically; use an
explicit composite key when child IDs are only unique within a parent. A targeted
child run can reconstruct only an immediate-parent field exactly matched by an
explicit `for_each` input binding; all other ancestry must be co-scheduled.

#### Recipe: type-discriminated nested payloads

Some APIs put a value under a key **equal to the record's type**. The canonical case is
Notion blocks: ~30 block types, each carrying its text under a key named for the type —
`paragraph.rich_text`, `heading_1.rich_text`, `code.rich_text`, and so on. Because the
dialect has no wildcard or `$..` to say "whichever key is present," pick one of these
**supported** patterns:

**(a) Ordered `paths` fallback — one column, recommended.** List the discriminant keys in
priority order; the first tier-1 path that resolves wins (ahead of `default`):

```yaml
output:
  block_id: { type: string, path: $.id }
  block_type: { type: string, path: $.type }
  text:
    type: string
    paths:
      - $.paragraph.rich_text
      - $.heading_1.rich_text
      - $.heading_2.rich_text
      - $.code.rich_text
    default: null
```

**(b) One concrete column per discriminant key, then COALESCE in the silver model.** Use
when you want each variant preserved in bronze:

```yaml
output:
  paragraph_text: { type: string, path: $.paragraph.rich_text, default: null }
  heading_1_text: { type: string, path: $.heading_1.rich_text, default: null }
  code_text: { type: string, path: $.code.rich_text, default: null }
```

```sql
-- silver model
COALESCE(paragraph_text, heading_1_text, code_text) AS text
```

**(c) Capture the whole block, unfurl in model SQL.** Keep the raw shape and resolve
downstream:

```yaml
output:
  block: { type: object, path: $, default: null }
```

Pattern (a) needs no downstream SQL; (b)/(c) trade an extra model step for keeping the
raw variants. Cross-linked from `starter-models-notion`.

### Step 4 — Validate → verify → extract

```bash
dogsled extract validate <source-name>
dogsled extract verify <source-name>
dogsled extract verify <source-name> --mock
# then, with the env var exported:
dogsled extract run --integration <source-name> <entity> --limit 5
```

`verify` cross-checks every `${{ env.X }}` reference against the source's
`auth_env_vars` (bundled `<name>/source.yml` files can also use their `meta.yml` `auth_setup`) — keep them in sync.
Runtime interpolation also requires declarations for `optional_headers`. A declared variable that is absent or empty omits the header. An undeclared name fails before any request.

## Incremental sync (cursors)

By default, a resource does a full refresh on every run. To pull only new or changed
records, add an `extract.incremental` block. Dogsled saves a bookmark for each stream as
a `STATE` protocol message. On the next run, it uses the bookmark to ask the API for only
the rows after the last cursor value.

The examples show the fields of a resource. For a complete resource file in a project, see
[Extract from an API](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/extract-from-an-api.md).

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

## Filtering — author-time scope

Use `extract-pipelines` as the capability reference before authoring filters.
This skill only shows the custom-API binding pattern: declare a caller-facing
`query.filters` binding and compile provider-supported values to HTTP query
parameters. Unmatched `extract.where` predicates remain client-side.

```yaml
query:
  filters:
    last_edited_time:
      operators: [gte]
      compile: { gte: { mode: http_query, param: updated_since } }
      bind: { gte: { input: since } }
```

For exact extract-predicate and query-filter operator vocabularies,
`stop_when` sorting rules, compile modes, and incremental composition, use
`extract-pipelines`; do not infer them from this connector example.

### Static request matrices and input projections

Use a dogsled pipeline `input_matrix` when one endpoint must be requested for a
bounded set of typed combinations. The matrix keeps one Resource stream and
table. Dogsled expands axes in authored order and limits in-flight requests with
`concurrency`:

```yaml
resources:
  - resource: historical_outrights
    input_matrix:
      axes:
        tour: [pga, euro]
        year: [2024, 2025]
        market: [win, top_10]
      concurrency: 4
```

Each axis must name a Resource input and each value must pass that input's type,
enum, and range checks. Axes cannot be empty or exceed 10,000 Cartesian tuples.
Dogsled rejects duplicate normalized tuples and conflicts with `inputs`.
Matrices support explicit `extract.incremental.strategy: full_refresh` only.
The integration rate limiter covers all tuples and retries. A matrix can also
compose with `extract.for_each`, which runs every tuple for each parent record.

If the API does not echo a request parameter, preserve it with an input
projection:

```yaml
input:
  tour: { type: string }
output:
  requested_tour: { type: string, from: { input: tour } }
  player_id: { type: string, path: $.player_id }
```

`from.input` must reference a declared input with the same type as the output.
Use `from.resource` only for mapped values from a `for_each` ancestor.

## Worked example — LangSmith

LangSmith (LangChain's observability/eval platform) ships no bundled connector.
Base URL `https://api.smith.langchain.com`, `x-api-key` header auth (bearer is
also accepted), limit/offset pagination, root-array responses.

`langsmith/source.yml`:

```yaml
spec_version: '2'
type: source
source_type: custom_api
dogsled_source_kind: custom_api
name: langsmith
description: LangSmith observability and evaluation platform by LangChain.
auth_env_vars:
  - LANGSMITH_API_KEY
transports:
  - id: default
    base_url: https://api.smith.langchain.com
    auth:
      type: api-key
      header: x-api-key
      key: ${{ env.LANGSMITH_API_KEY }}
    timeout_ms: 30000
    retry:
      retry_on: [429, 500, 502, 503]
      max_retries: 3
      backoff: exponential
      retry_after_header: true
    rate_limit:
      requests_per_second: 10
      burst: 20
    headers:
      Accept: application/json
default_transport: default
```

> Bearer-token alternative (LangSmith also accepts `Authorization: Bearer`):
>
> ```yaml
> auth:
>   type: bearer
>   token: ${{ env.LANGSMITH_API_KEY }}
> ```

`langsmith/meta.yml`:

```yaml
display_name: LangSmith
category: developer-tools
tags: [observability, evaluation, llm, langchain]
docs_url: https://docs.smith.langchain.com
```

`langsmith/resources/datasets.yml` — a paginated list endpoint with JSONPath
record extraction off the root array:

```yaml
type: resource
name: datasets
description: List datasets in the LangSmith workspace.
api:
  endpoint: /datasets
  method: GET
  query_params:
    limit: ${{ input.limit }}
    offset: ${{ input.offset }}
input:
  limit: { type: integer, default: 100, minimum: 1, maximum: 100 }
  offset: { type: integer, default: 0, minimum: 0 }
output:
  id: { type: string, path: $.id, description: Unique dataset id (UUID). }
  name: { type: string, path: $.name }
  data_type: { type: string, path: $.data_type }
  example_count: { type: integer, path: $.example_count }
  created_at: { type: timestamp, path: $.created_at }
  modified_at: { type: timestamp, path: $.modified_at }
extract:
  record_path: $
  pagination:
    type: offset
    offset_param: offset
    limit_param: limit
  table:
    primary_key: [id]
```

Then:

```bash
export LANGSMITH_API_KEY=ls__...
dogsled extract validate langsmith
dogsled extract verify langsmith
dogsled extract run --integration langsmith datasets --limit 5
```

## Quality checklist

- `source_type: custom_api` and `auth_env_vars` are set; `base_url` is HTTPS.
- Every `${{ env.X }}` reference appears in `auth_env_vars`.
- Each resource has a non-empty `description`, ≥1 `output` field with a
  JSONPath `path` (or an ordered `paths` fallback — one or the other, not both),
  `extract.record_path`, and `extract.table.primary_key`.
- Paginated endpoints declare `extract.pagination` (or `extract.paginated:
false` for bounded lists).
- Incremental resources set `extract.incremental` with a `cursor_field` that
  exists in `output` (see **Incremental sync (cursors)** above).
- No raw secrets in YAML — env-var indirection only.
