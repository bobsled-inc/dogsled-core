---
name: add-custom-mcp-integration
description: Author a custom_mcp source for any remote MCP server (Model Context
  Protocol over streamable HTTP) purely in YAML — inline mcp_http transport (url
  + auth + auth_env_vars), one resource_kind mcp resource per tool, then
  validate/verify/extract. Use when the MCP server isn't in the bundled catalog.
---

# Add a Custom MCP Integration

Use this skill to add a reviewed MCP-backed extraction integration.

## Workflow

1. Read the nearest package guide and inspect the existing implementation and tests.
2. Resolve the decisions below before editing.
3. Use the established schemas, interfaces, security helpers, and error contracts.
4. Implement the smallest compatible change with regression coverage.
5. Run the focused checks, then the repository gate.

## Decisions

- Choose HTTP or stdio transport and an exact, immutable command or endpoint shape.
- Map tool arguments, pagination, authentication, retry, and decoded response limits declaratively.
- Preserve SSRF, redirect, header, subprocess, environment, and credential invariants.

## Completion

- Validate the integration and mock at least one resource and pagination path.
- Cover rejected transports, unsafe command shapes, limits, retry, and redaction behavior.
- Run integration, extractor, security, and repository gates.

## Detailed Reference

Load the full reference only when the task needs its schemas, command tables, examples,
or troubleshooting detail:

# Add a custom MCP server source (`custom_mcp`)

Use this when a user wants to extract data from a remote MCP server that
Dogsled does **not** ship a bundled connector for. A `custom_mcp` source is
**fully self-describing**: you author a `source.yml` with an inline
`mcp_http` transport (`url` + `auth`) and one declarative resource per
tool you want to call. There is **no per-connector code module** and
**no catalog entry required** — the YAML runs directly against Dogsled's
generic MCP extractor.

## When to use a different skill

- The MCP server already has a bundled connector (e.g. `linear`, `notion`)
  → `explore-integration`. Bundled connectors carry curated resource lists
  and richer auth metadata.
- You don't know the server's tools and want to scaffold extraction YAML
  from its live tool list → `mcp-discover`. Run that first; it generates
  the resource shells. Then return here to wire them up as a `custom_mcp`
  source.
- The user wants to _author_ their own MCP server first → `build-mcp-server`.
  Build it, deploy it to a public HTTPS URL, then return here.
- The source is a REST/GraphQL API → `add-custom-api-integration`.
- The source is a warehouse/database → `add-warehouse-source`.

## What a `custom_mcp` source is

- **YAML-only.** No per-connector code, no catalog entry.
- **One inline transport of `type: mcp_http`.** Dogsled's
  `McpHttpTransportSchema` accepts `url` (HTTPS-only), optional `auth`,
  `headers`, `timeout_ms`, `retry`, `rate_limit`. `mcp_stdio` is
  **rejected at strict-schema time** for `custom_mcp` — the hosted
  extractor doesn't run customer-supplied binaries. If you try, the
  validator emits:

  ```text
  custom_mcp sources may only declare mcp_http transports (got "mcp_stdio")
  ```

- **One resource per tool.** Dogsled's `McpToolConfigSchema` defines the
  `tool:` block — `tool_name` (required), `arguments` (optional, with
  `${{ input.X }}` / `${{ env.X }}` interpolation), `timeout_ms`. The
  outer resource declares `input:` for tool argument inputs and
  `output:` columns mapped from the tool's JSON response via JSONPath.
- **HTTPS only + SSRF enforced.** `url` must be HTTPS
  (`AbsoluteHttpsUrlSchema`). At runtime, `createStreamableHttpTransport`
  in `@bobsled-inc/extractor` blocks private/loopback/metadata hosts and
  runs DNS pre-resolution to mitigate DNS rebinding. The only escape
  hatch is the `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1` process env var
  (local dev), which is **not** settable from YAML.

## File layout

```text
<source-name>/
  source.yml                # source_type: custom_mcp, inline mcp_http transport
  meta.yml                  # display metadata (auth_setup optional)
  resources/
    <tool-name>.yml         # one resource per tool, with tool: + extract: blocks
```

## Step 1 — Write `source.yml`

Declare the kind, the env vars the transport interpolates, and one
inline `mcp_http` transport. Auth is one of `none`, `bearer`, or
`api-key` (Dogsled's `McpTransportAuthSchema` also supports `oauth2`
client_credentials; if you need that, hand-author the transport — this
skill stays focused on the simple shapes).

Bearer auth (most common — Linear, Notion, GitHub MCP):

```yaml
spec_version: '2'
type: source
source_type: custom_mcp # Dogsled-visible marker
dogsled_source_kind: custom_mcp # orchestrator / host application marker (Dogsled ignores it)
name: <source-name>
description: <one line>
auth_env_vars: # env vars the transport interpolates
  - <ENV_VAR_NAME>
transports:
  - id: default
    type: mcp_http
    url: https://mcp.example.com/mcp
    auth:
      type: bearer
      token: ${{ env.<ENV_VAR_NAME> }}
    timeout_ms: 30000
    retry:
      max_retries: 3
      backoff: exponential
    rate_limit:
      requests_per_second: 5
      burst: 10
    headers:
      User-Agent: dogsled-extractor
default_transport: default
```

API-key header auth:

```yaml
transports:
  - id: default
    type: mcp_http
    url: https://mcp.example.com/mcp
    auth:
      type: api-key
      header: x-api-key
      key: ${{ env.<ENV_VAR_NAME> }}
```

No auth (public read-only MCP servers — rare but valid):

```yaml
transports:
  - id: default
    type: mcp_http
    url: https://mcp.example.com/mcp
    auth:
      type: none
```

> **SSRF + HTTPS.** `url` and every tool call go through the extractor's
> public-host enforcement — private / loopback / metadata hosts are
> blocked at `createStreamableHttpTransport` time, with a DNS
> pre-resolution check against the same allowlist. HTTPS is enforced by
> `AbsoluteHttpsUrlSchema`. The only escape hatch is
> `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1`, settable only in the
> process environment (never from YAML).

## Step 2 — Write `meta.yml`

```yaml
display_name: <Human Name>
category: developer-tools # crm | marketing | finance | communication | analytics | cloud-infra | productivity | support | task-management
tags: [<tag>, <tag>]
docs_url: https://docs.example.com
# auth_setup is OPTIONAL for custom_mcp — env vars are declared in
# source.yml `auth_env_vars`.
```

## Step 3 — One resource per tool

Each resource declares which tool to call, what inputs to feed it, and
how to extract rows from the tool's JSON response.

```yaml
type: resource
name: <entity>
via: default # transport id from source.yml (omit if default_transport matches)
description: <what this tool returns>
tool:
  tool_name: <tool name as advertised by the MCP server>
  arguments:
    # Static arguments + interpolated inputs via ${{ input.X }}.
    workspace_id: ${{ input.workspace_id }}
    limit: 100
input:
  workspace_id:
    type: string
    required: true
    description: Workspace UUID to scope the call to
output:
  id:
    type: string
    path: $.id
    description: Unique id
  name:
    type: string
    path: $.name
  created_at:
    type: timestamp
    path: $.created_at
extract:
  # JSONPath into the tool response that points at the record array. Use
  # `$` for a root array, `$.items` for { items: [...] }, `$.data.things`
  # for nested wrappers.
  record_path: $.items
  # Most MCP tools paginate via their own arguments (e.g. cursor / offset);
  # if a tool returns everything in one call, set pagination: none.
  pagination:
    type: none
  table:
    primary_key:
      - id
```

If the tool needs to be called once per row from another resource (e.g.
`get_project` once per project id from `list_projects`), use
`extract.for_each`:

```yaml
extract:
  for_each:
    resource: <parent-resource-name>
    field: id
    input: project_id # the input on THIS resource that receives the value
    concurrency: 1 # optional, 1..64 — iterations in flight. Default 1.
  record_path: $
```

`concurrency` defaults to `1` (strictly sequential). Raise it to overlap
in-flight iterations when per-request round-trip time is the bottleneck and
the integration's `rate_limit` still has headroom — the global token bucket
remains the absolute rps cap. A failing iteration does not cancel its
siblings. One that leaves records unread (a timeout, a dropped connection,
JSON-RPC error -32603 or an unlisted error code, a 429 or 5xx after the
retries, or any failure after its first page) fails the Resource once the
others finish. One that fails before its first page for its own reason, such
as a 404, logs a warning and is skipped. If every iteration fails, the
Resource fails, unless each failure was a 404 or 410 before any page.

If the tool response omits the parent key, keep it as a typed field in the
child's canonical output schema:

```yaml
output:
  id: { type: string, path: $.id }
  project_id:
    type: string
    from: { resource: projects, path: $.id }
extract:
  for_each:
    resource: projects
    field: id
    input: project_id
  table:
    primary_key: [project_id, id]
```

The source must be the immediate parent or a proven ancestor in the same fan-out
chain. `from.path` can traverse only declared mapped output (including declared
`properties`/`items`), never inputs, raw tool responses, headers, auth, or
environment. Its terminal type must match the child field type, and `from` is
mutually exclusive with `path` and `paths`. Primary keys remain explicit. A targeted
child run can reconstruct only an immediate-parent field exactly matched by an
explicit `for_each` input binding; all other ancestry must be co-scheduled.

To pull only new or changed rows instead of re-listing everything, add an
`extract.incremental` block. For MCP (`tool:`) resources use the `filter` or
`server_filter` strategy — the default `cursor` strategy is HTTP-only (it needs
a request parameter, which MCP tools do not have).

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

## Step 4 — Validate → verify → extract

```bash
dogsled extract validate <source-name>
dogsled extract verify <source-name>
dogsled extract verify <source-name> --mock
# then, with the env var exported:
export <ENV_VAR_NAME>=...
dogsled extract run --integration <source-name> <entity> --limit 5
```

- `validate` — schema-level check (source/transport/resource shapes,
  `mcp_stdio` rejection for `custom_mcp`, HTTPS, unique transport ids).
- `verify` — cross-checks every `${{ env.X }}` reference against
  `auth_env_vars` (bundled `<name>/source.yml` files can also use their `meta.yml` `auth_setup`), plus a live
  reachability check on the MCP server (skip with `--mock`).
- `run` — calls the real MCP server. `--limit N` caps record count for
  smoke tests.

## Worked example — Linear MCP as a BYO source

Linear ships a bundled `linear` source, but the example below shows how
to wire its public MCP endpoint (`https://mcp.linear.app/mcp`) as a
`custom_mcp` source — a runnable demonstration of the pattern. For a
real BYO MCP server, swap the URL and tool names.

`linear_mcp/source.yml`:

```yaml
spec_version: '2'
type: source
source_type: custom_mcp
dogsled_source_kind: custom_mcp
name: linear_mcp
description: Linear team data via the public Linear MCP server.
auth_env_vars:
  - LINEAR_API_KEY
transports:
  - id: default
    type: mcp_http
    url: https://mcp.linear.app/mcp
    auth:
      type: bearer
      token: ${{ env.LINEAR_API_KEY }}
    timeout_ms: 30000
    retry:
      max_retries: 3
      backoff: exponential
    rate_limit:
      requests_per_second: 5
      burst: 10
default_transport: default
```

`linear_mcp/meta.yml`:

```yaml
display_name: Linear (via MCP)
category: task-management
tags: [linear, mcp, projects, issues]
docs_url: https://linear.app/docs
```

`linear_mcp/resources/teams.yml` — call the `list_teams` tool, root-array
response, no pagination:

```yaml
type: resource
name: teams
description: List Linear teams in the workspace.
tool:
  tool_name: list_teams
output:
  id:
    type: string
    path: $.id
    description: Team UUID.
  name:
    type: string
    path: $.name
  key:
    type: string
    path: $.key
extract:
  record_path: $.teams
  pagination:
    type: none
  table:
    primary_key:
      - id
```

`linear_mcp/resources/cycles.yml` — call `list_cycles` once per team via
`for_each`:

```yaml
type: resource
name: cycles
description: Active cycles for each Linear team.
tool:
  tool_name: list_cycles
  arguments:
    teamId: ${{ input.team_id }}
    type: current
input:
  team_id:
    type: string
    required: true
    description: UUID of the team to list cycles for.
output:
  id:
    type: string
    path: $.id
  number:
    type: integer
    path: $.number
  name:
    type: string
    path: $.name
  starts_at:
    type: timestamp
    path: $.startsAt
  ends_at:
    type: timestamp
    path: $.endsAt
  progress:
    type: number
    path: $.progress
extract:
  for_each:
    resource: teams
    field: id
    input: team_id
  record_path: $.cycles
  pagination:
    type: none
  table:
    primary_key:
      - id
```

Then run:

```bash
export LINEAR_API_KEY=lin_api_...
dogsled extract validate linear_mcp
dogsled extract verify linear_mcp
dogsled extract run --integration linear_mcp teams --limit 5
dogsled extract run --integration linear_mcp cycles --limit 5
```

## Common gotchas

- **`mcp_stdio` rejected.** custom_mcp may only declare `mcp_http`.
  Error: `custom_mcp sources may only declare mcp_http transports (got
"mcp_stdio")`. If you genuinely need stdio (an unsupported edge case),
  ship a bundled integration instead.
- **`url` must be HTTPS.** `AbsoluteHttpsUrlSchema` rejects `http://` and
  bare hostnames. Error: `Must be an absolute HTTPS URL`.
- **Private host blocked.** A `url` resolving to a private IP / localhost
  / cloud-metadata host is rejected at runtime: `MCP HTTP URL
"<host>" targets a private or internal host`. Use
  `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1` for local dev only.
- **`MISSING_AUTH_SETUP` from `verify`.** Every `${{ env.X }}` reference
  in the source must appear in `auth_env_vars`. Add it.
- **`Transport "X" not found in source "Y"`.** A resource's `via:` (or
  the source's `default_transport`) names a transport id that doesn't
  exist. Match exactly.
- **Single object vs list.** If the tool returns a single record, use
  `record_path: $`. If it returns `{ items: [...] }`, use
  `record_path: $.items`. If it returns `{ data: { things: [...] } }`,
  use `record_path: $.data.things`.
- **OAuth2 MCP servers.** Dogsled's `McpTransportAuthSchema` accepts
  `type: oauth2` with `grant_type: client_credentials`, `token_url`,
  `client_id`, `client_secret`. This skill stays focused on
  none/bearer/api-key; for OAuth2, hand-author the transport block from
  the schema and verify with `--mock`.
- **Tool inputs declared but never referenced.** `input:` declares
  inputs the resource accepts but `tool.arguments` is what's sent to the
  tool. Make sure every input you declare is actually referenced via
  `${{ input.X }}` somewhere in `tool.arguments`, otherwise it's dead
  config.

## Quality checklist

Before handing back to the user:

- [ ] `source.yml` has `source_type: custom_mcp` and
      `dogsled_source_kind: custom_mcp`.
- [ ] `transports[0].type === 'mcp_http'` and `url` is absolute HTTPS.
- [ ] No `mcp_stdio` transports anywhere in the bundle.
- [ ] `auth_env_vars` lists every env var the transport references.
- [ ] No raw secrets in YAML — `${{ env.X }}` only.
- [ ] Each resource has `tool.tool_name`, at least one `output[*].path`,
      `extract.record_path`, `extract.table.primary_key`.
- [ ] Paginated tools declare `extract.pagination` (or
      `pagination: none` for bounded lists).
- [ ] Incremental tools set `extract.incremental` with `filter` or
      `server_filter` and a `cursor_field` that exists in `output` (the
      `cursor` strategy is HTTP-only).
- [ ] `dogsled extract validate <source>` returns clean.
- [ ] `dogsled extract verify <source>` returns clean.

## Related

- `build-mcp-server` — build a remote MCP server from scratch, then
  connect it via this skill.
- `mcp-discover` — auto-scaffold resource YAML from a live MCP server's
  tool list, then refine it here.
- `add-custom-api-integration` — same pattern but for REST / GraphQL.
