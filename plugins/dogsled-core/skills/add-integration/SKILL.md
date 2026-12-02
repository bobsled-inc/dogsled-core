---
name: add-integration
description: Add a new API integration to the @bobsled-inc/integrations library.
  Automates OpenAPI spec discovery, YAML generation, curation, and validation.
---

# Add Integration

Automates adding a new API integration to `packages/integrations/`. Leverages `dogsled extract generate` for OpenAPI-based generation, with fallback to manual authoring.

## Usage

```
/add-integration <service-name>
```

Example: `/add-integration stripe`

## Workflow

### Step 1: Check if integration already exists

```bash
ls packages/integrations/integrations/<name>/
```

If it exists, ask the user whether to regenerate/update or abort.

### Step 2: Find the OpenAPI spec

1. Search the web for `<service-name> OpenAPI spec` or `<service-name> API specification`
2. Common locations:
   - GitHub repos (e.g., `github.com/<org>/openapi`)
   - Official docs (e.g., `docs.<service>.com/openapi.json`)
   - SwaggerHub, APIs.guru
3. If no OpenAPI spec exists, fall back to **manual authoring** (Step 2b)

### Step 2b: Manual authoring (no OpenAPI spec)

1. Fetch the API documentation using WebFetch
2. Identify the base URL, auth method, and key endpoints
3. Write `integration.yml` and resource YAMLs by hand following the patterns in `packages/integrations/integrations/_template/`
4. Skip to Step 5

### Step 3: Generate YAMLs from OpenAPI

```bash
cd packages/dogsled && pnpm dev extract generate <openapi_url> --directory /tmp/integration-staging --integration <name>
```

Read all generated files in `/tmp/integration-staging/`.

### Step 4: Review and curate

1. Read each generated file
2. Resolve all `# REVIEW:` annotations — make decisions, remove the markers
3. **Curate resources** — keep the most useful endpoints (the 80% use case):
   - Keep: list endpoints, get-by-id endpoints, search endpoints
   - Remove: internal/admin-only endpoints, webhook management, bulk operations
4. For large APIs (e.g., AWS with 200+ services), ask the user which resource groups to include
5. **Wire up `for_each` for child endpoints** — If a resource's endpoint contains a path parameter referencing a sibling resource (e.g., `/campaigns/${{ input.campaign_id }}/leads`), add a `for_each` block in the `extract` section:

   ```yaml
   extract:
     for_each:
       resource: campaigns # sibling resource to iterate over
       field: id # field from the parent resource
       input: campaign_id # maps to this resource's required input
       concurrency: 1 # optional, 1..64 — iterations in flight. Default 1 (sequential).
   ```

   The test suite will catch missing `for_each` configs automatically.

   If the child response does not repeat the parent key, retain it by declaring a
   typed contextual field in the child's canonical `output` schema:

   ```yaml
   output:
     campaign_id:
       type: string
       from:
         resource: campaigns
         path: $.id

   extract:
     for_each:
       resource: campaigns
       field: id
       input: campaign_id
     table:
       primary_key: [campaign_id, id]
   ```

   `from.resource` must be the immediate parent or a proven ancestor in the same
   `for_each` chain. `from.path` resolves only through that ancestor's declared,
   mapped `output`; it cannot expose inputs, raw responses, headers, auth, or
   environment values. The child field type must match the referenced output type,
   and `from` cannot be combined with `path` or `paths`. Nested paths require the
   ancestor output to declare the traversed `properties`/`items` shape. Dogsled does
   not add contextual fields to the primary key, so declare a composite key
   explicitly when child IDs are parent-scoped. A targeted child run can reconstruct
   only an immediate-parent field exactly matched by an explicit `for_each` input
   binding; all other ancestry must be co-scheduled.

   **`concurrency:` notes.** Default `1` keeps the legacy sequential behavior. Raising it overlaps in-flight iterations against the existing integration `rate_limit` token bucket — the rps cap from `integration.yml` remains absolute, so setting `concurrency` above `rate_limit.burst` just queues against the bucket. Raise it for large fan-outs where per-request RTT (not the rps budget) is the bottleneck (e.g. thousands of child reads against a 3 rps API). A failing iteration does not cancel its siblings. One that leaves records unread (a timeout, a dropped connection, a 429 or 5xx after the retries, or any failure after its first page) fails the Resource once the others finish. One that fails before its first page for its own reason, such as a 404 from the child endpoint, logs a warning and is skipped. If every iteration fails, the Resource fails unless every child HTTP endpoint returned 404 or 410 before any page. A failed token request or missing MCP endpoint leaves records unread.

6. **Add incremental sync where supported** — if an endpoint exposes a
   since/updated-after parameter or time filter, set `extract.incremental` so
   the connector pulls only new or changed rows instead of full-refreshing every
   run (see **Incremental sync (cursors)** below).
7. Ensure every resource has:
   - A non-empty `description`
   - `extract.table.primary_key` set
   - At least one output field with a valid JSONPath
   - HTTPS-only URLs

### Step 5: Create `meta.yml`

Create `packages/integrations/integrations/<name>/meta.yml` with:

```yaml
display_name: <Human-readable name>
category: <one of: developer-tools, crm, marketing, finance, communication, analytics, cloud-infra, productivity>
tags: [<relevant tags>]
logo_url: <favicon or logo URL>
docs_url: <official API docs URL>
openapi_url: <source OpenAPI spec URL, if used>
auth_setup:
  - env: <ENV_VAR_NAME>
    description: <what this token/key is>
    docs_url: <link to auth docs>
```

Declare every referenced environment variable in `auth_env_vars`, including optional headers. Bundled `<name>/source.yml` files can also use declarations from their `meta.yml` `auth_setup`. Optional headers are omitted when a declared variable is absent or empty.

### Step 6: Move to library

```bash
mkdir -p packages/integrations/integrations/<name>/resources
```

Copy finalized `integration.yml` and resource YAMLs into position:

- `packages/integrations/integrations/<name>/integration.yml`
- `packages/integrations/integrations/<name>/meta.yml`
- `packages/integrations/integrations/<name>/resources/<resource>.yml`

### Step 7: Validate and check against OpenAPI spec

Run validation and OpenAPI diff checks — these catch most config issues without needing API credentials:

```bash
# Static validation: schema correctness + input completeness
dogsled extract validate --integration <name>

# OpenAPI spec diff: endpoint mismatches, field type drift, missing fields
# Auto-resolves the OpenAPI URL from meta.yml if openapi_url is set
dogsled extract check <name>

# Or provide the URL explicitly:
dogsled extract check <name> --openapi <openapi-url-or-path>
```

**Fix all errors before proceeding.** Warnings are informational — review but don't necessarily fix:

| Severity | Action                                                                      |
| -------- | --------------------------------------------------------------------------- |
| `error`  | Must fix: endpoint not found, method mismatch, missing required body fields |
| `warn`   | Review: field type mismatches, pagination drift, aggressive rate limits     |
| `info`   | Optional: API fields not yet mapped in resource output                      |

### Step 8: Smoke test auth

If the user has API credentials available, run:

```bash
dogsled extract test-auth <name>
```

All resources should return 200. If failures occur:

- Check `integration.yml` auth config `${{ env.* }}` references match the actual env var names
- Verify env vars match `meta.yml` `auth_setup` entries
- Confirm API endpoints are correct and accessible

If no credentials are available, note that and move on.

### Step 9: Run tests

```bash
pnpm --filter @bobsled-inc/integrations test
```

All tests must pass. Fix any failures before proceeding.

### Step 10: Report

Print a summary:

```
Added integration: <name>
  Display name: <display_name>
  Category: <category>
  Resources: <count> (<list of names>)
  Auth: <env var names>
```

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

## Quality Requirements

- Zero `# REVIEW:` annotations in final files
- Every resource has `extract.table.primary_key`
- Every resource has ≥1 output field
- All URLs use HTTPS
- `integration` field in each resource matches the directory name
- No duplicate endpoints within an integration
- Child endpoints must have `for_each` wired to their parent resource
- Resources with a usable cursor parameter declare `extract.incremental`, and
  `cursor_field` references an output field
- All integration tests pass after adding

## Categories

| Category          | Examples                                          |
| ----------------- | ------------------------------------------------- |
| `developer-tools` | GitHub, GitLab, Bitbucket, Jira, Linear, CircleCI |
| `crm`             | Salesforce, HubSpot, Pipedrive, Close             |
| `marketing`       | Mailchimp, Sendgrid, Brevo, ActiveCampaign        |
| `finance`         | Stripe, QuickBooks, Xero, Plaid                   |
| `communication`   | Slack, Discord, Twilio, Intercom                  |
| `analytics`       | Google Analytics, Mixpanel, Amplitude, PostHog    |
| `cloud-infra`     | AWS, GCP, Azure, Datadog                          |
| `productivity`    | Notion, Airtable, Google Sheets, Asana            |
