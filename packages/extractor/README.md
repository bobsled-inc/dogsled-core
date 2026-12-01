# @bobsled-inc/extractor

The `@bobsled-inc/extractor` package runs extractions. It reads integration and
resource YAML files, pulls data from APIs, databases, files, and Model Context Protocol
(MCP) servers, and writes Dogsled protocol messages. This page describes the package
and its YAML for contributors. For a task-based introduction, see
[Extract from an API](../../docs/guides/extract-from-an-api.md).

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own; you run it through the `dogsled extract` commands.

## Where it fits

An integration file defines the transport that its resources share: base URL,
authentication, retries, rate limits, and headers. A resource file defines what to
read: extraction, lookup, and query operations, output mapping, pagination, and
incremental state.

The extractor writes data messages to standard output and logs and metrics to
standard error. `dogsled load run` reads the data messages and loads them into a
destination. Applications can import the extractor framework from
`@bobsled-inc/dogsled/extractor/extractor` and the SFTP helpers from
`@bobsled-inc/dogsled/sftp`.

## Quick start

To scaffold a project and check it, run the following commands:

```bash
dogsled extract init my-project --integration acme_api
cd my-project
dogsled extract validate
dogsled extract validate acme_api/items
dogsled extract discover acme_api --no-check-api
```

`extract init` writes an example integration that points at `https://api.example.com`
and an `items` resource. Choose a name that isn't a built-in integration: a local
integration named, for example, `github` combines with the built-in GitHub resources.

To extract from your API, edit `integrations/acme_api.yml` and
`resources/acme_api/items.yml`, set the token variable that the integration names,
and run the resource:

```bash
dogsled extract run --integration acme_api items
```

## Project layout

A project has the following layout:

```text
my-project/
  extractor.yml
  integrations/
    github.yml
  resources/
    github/
      issues.yml
      repos.yml
  .extractor/
    state.json
  output/
  batch/
```

Dogsled creates `.extractor/`, `output/`, and `batch/` when it first writes state,
file output, or batch files.

## Destinations

The extractor writes protocol messages and doesn't choose a destination. To load the
records, pipe them into `dogsled load run`, use `dogsled pipeline`, or bind a
destination to a pipeline in `dogsled.yml`. For more information, see
[Load data](../../docs/guides/load-data.md).

`extractor.yml` can also hold a `default_load` block with an `integration` and
optional `overrides` and `defaults`. The extractor reads only `defaults.schema_behavior`
from it, as the default `schema_behavior` of each `SCHEMA` message. A warehouse
resource can carry its own `load` block with `overrides` and `defaults`, but no
`integration`, and that block replaces the project default. API resources don't
accept a `load` block. The legacy `target` field on resources and `default_target`
in `extractor.yml` are still accepted and are deprecated.

## Integration spec

An integration holds the transport settings that its resources share:

```yaml
spec_version: '1'
type: integration
name: github
auth_env_vars: [GITHUB_READ_TOKEN, ACTING_USER]
description: GitHub REST API
transport:
  type: http
  base_url: https://api.github.com
  auth:
    type: bearer
    token: '${{ env.GITHUB_READ_TOKEN }}'
  timeout_ms: 30000
  retry:
    retry_on: [429, 503]
    max_retries: 3
    backoff: exponential
    retry_after_header: true
  rate_limit:
    requests_per_second: 10
    burst: 20
  headers:
    Accept: application/vnd.github.v3+json
  # Sent only when every referenced variable resolves to a non-empty value;
  # omitted otherwise instead of failing the request. Use it for values the
  # executing host supplies per request (an acting-user assertion, a tenant
  # hint). Declare these names in auth_env_vars even when they are optional.
  # A `headers` entry with the same name always wins.
  optional_headers:
    x-acting-user: '${{ env.ACTING_USER }}'
```

## Resource spec

A resource describes how to read data. It can support extraction, lookup, query, or a
mix of these operations. It needs the `extract` block only when it runs in a
pipeline:

```yaml
spec_version: '1'
type: resource
name: issues
integration: github
description: Extract issues for a repository

api:
  endpoint: '/repos/${{ input.owner }}/${{ input.repo }}/issues'
  method: GET
  query_params:
    per_page: '${{ input.per_page }}'
    state: all

input:
  owner:
    type: string
    default: bobsled-inc
  repo:
    type: string
    default: demo-repo
  per_page:
    type: integer
    default: 100

output:
  id:
    type: integer
    path: '$.id'
  title:
    type: string
    path: '$.title'
  updated_at:
    type: timestamp
    path: '$.updated_at'

extract:
  record_path: '$'
  pagination:
    type: link_header
  incremental:
    cursor_field: updated_at
    cursor_param: since
    cursor_type: timestamp
  table:
    primary_key: [id]
    # load_strategy: merge  # optional — auto-derived from incremental + primary_key

lookup:
  description: Fetch one issue by number
  api:
    endpoint: '/repos/${{ input.owner }}/${{ input.repo }}/issues/${{ input.id }}'
    method: GET
  input:
    owner:
      type: string
      default: bobsled-inc
    repo:
      type: string
      default: demo-repo
    id:
      type: string
      required: true
```

A lookup-only resource doesn't need an extraction endpoint or an `extract` block:

```yaml
type: resource
name: user
via: default
description: Look up one user by ID

output:
  id:
    type: string
    path: '$.id'
  name:
    type: string
    path: '$.name'

lookup:
  description: Look up one user by ID
  api:
    endpoint: '/users/${{ input.user_id }}'
    method: GET
  input:
    user_id:
      type: string
      required: true
  extract:
    record_path: '$.data.user'
```

Run this resource with `dogsled extract lookup`. An extraction run or extraction plan
rejects it because it has no extraction operation.

## Parent context in fan-out records

Use `extract.for_each` when the extractor must call a child endpoint once for every
record that another resource emits. If the child response doesn't repeat the parent
identifier, declare that identifier as a normal child `output` field and source it
from the parent:

```yaml
input:
  project_id:
    type: integer
    required: true

output:
  id:
    type: string
    path: $.id
  project_id:
    type: integer
    from:
      resource: projects
      path: $.id

extract:
  for_each:
    resource: projects
    field: id
    input: project_id
  record_path: $.results
  table:
    primary_key: [project_id, id]
```

The contextual field is part of the resource's output schema, so it appears in
emitted records, loader schemas, previews, filters, and generated Model Spec sources.
`from` can't be combined with `path` or `paths`, and the declared child type must
match the type of the referenced parent output.

`from.resource` can name the immediate `for_each` parent or any proven ancestor in
the same fan-out chain. This lets a nested organization, project, and event resource
keep both ancestor keys without passing the organization ID through every
intermediate request:

```yaml
output:
  organization_id:
    type: string
    from: { resource: organizations, path: $.id }
  project_id:
    type: integer
    from: { resource: projects, path: $.id }
```

Context paths resolve against the ancestor's declared, mapped `output`, not its raw
API response or request configuration. Nested paths are allowed only where the
ancestor output declares the corresponding `properties` or `items`. Opaque objects,
unrelated resources, inputs, headers, authentication values, and environment values
can't be projected. Include every required parent in the extraction so that Dogsled
can establish the lineage. A run that targets a child directly can reconstruct only
an immediate-parent value that is exactly the explicitly supplied `for_each` input
binding. Every other ancestor projection requires the ancestors to run in the same
extraction.

Dogsled never changes a child's primary key. If child IDs are scoped to their
parent, declare the composite key explicitly, as the preceding example does.
Resources without contextual outputs keep their existing behavior.

## Filtering

Three extract-time options scope an extraction without custom code. Each has a
distinct role, and you can combine them, as the following table shows:

| Option                   | Role            | Effect                                                           |
| ------------------------ | --------------- | ---------------------------------------------------------------- |
| `extract.where`          | Data invariant  | Drops each record that fails the predicate before it's emitted   |
| `extract.stop_when`      | Pagination cost | Stops paging after a whole page is past the window               |
| `extract.for_each.where` | Fan-out cost    | Drops parents before iterating, so their children aren't fetched |

### Limit an extraction to a rolling window

To extract only the records updated in the last six months, and to stop calling the
API after the pages pass that window, set `where` and `stop_when` on the same field:

```yaml
extract:
  record_path: $.data.issues.nodes
  where:
    - field: updated_at
      gte: '-6mo' # invariant: no emitted row older than 6 months
  stop_when:
    field: updated_at
    gte: '-6mo' # cost: stop walking once the API is past the window
    requires_sort: { field: updated_at, direction: desc }
```

`stop_when` reads each page's records before `where` runs, so a strict `where`
doesn't hide the signal that stops paging.

If you declare only `where`, you get the invariant but read every page. If you
declare only `stop_when`, paging stops early, but the last page emits some records
from before the cutoff, because `stop_when` stops pages, not records.

### Other options

The filtering options also behave as follows:

- `extract.where` predicates are pushed down into the request when the resource's
  `query.filters[<field>].compile.<op>` binding matches. The other predicates run on
  the client after the response is mapped. The resource declares what can be pushed
  down, so you don't change the predicates.
- Validation checks `extract.stop_when.requires_sort` against `api.query_params` and
  `api.request_body`. This check keeps a resource from stopping on the first page of a
  feed sorted in ascending order.
- `extract.for_each.where` filters parent records before iteration, so the extractor
  never fetches children for parents that don't match:

  ```yaml
  for_each:
    resource: nt_pages
    field: id
    input: block_id
    where:
      - field: last_edited_time
        gte: '-6mo'
  ```

Predicates support the `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, and `contains`
operators. A resource can also have `extract.record_filters`, which bind to CLI inputs
and support only `in`. `record_filters` runs first.

## Templating

Specs support the following templates:

- `${{ input.foo }}`
- `${{ env.NAME }}`
- `${{ secrets.NAME }}`

The `--input` option sets `input` values:

```bash
dogsled extract run --integration github issues --input owner=my-org --input repo=my-repo
```

## Commands

The following examples show each command. For every option, see the
[CLI reference](../../docs/reference/cli.md).

To create a new extractor project, run `extract init`:

```bash
dogsled extract init demo --integration acme_api
```

To validate every integration and resource file, or the ones that you name, run
`extract validate`:

```bash
dogsled extract validate
dogsled extract validate github
dogsled extract validate github/issues
dogsled extract validate --check-env
```

To list the resources of an integration, run `extract discover`:

```bash
dogsled extract discover github
dogsled extract discover github --probe
```

To extract records, run `extract run`:

```bash
dogsled extract run
dogsled extract run --integration github
dogsled extract run --integration github issues repos
dogsled extract run --integration github issues --limit 100
dogsled extract run --integration github issues --output file
dogsled extract run --integration github issues --full-refresh
```

To look up records with a resource's lookup operation, run `extract lookup`:

```bash
dogsled extract lookup --integration github --resource issues --input id=42
```

To extract the records in a cursor range, run `extract topup`:

```bash
dogsled extract topup --integration github --resource issues --since 2h
dogsled extract topup --integration github --resource issues --since 2026-03-01T00:00:00Z --until 2026-03-15T00:00:00Z
dogsled extract topup --integration github --resource issues --since 1d --advance-state
```

## Output

The extractor emits the following protocol messages as JSON Lines:

- `SCHEMA`: includes `load_strategy`, an optional `schema_behavior`, and an optional
  `cursor_field` taken from the resource.
- `RECORD`
- `STATE`
- `BATCH`: points at batch files, which are `jsonl` by default and `parquet` with
  `--batch-format parquet` or `default_batch_format: parquet` in `extractor.yml`.

Logs and metrics go to standard error. Data goes to standard output or, with
`--output file`, to `output/<stream>.jsonl`.

## Load strategy resolution

The extractor resolves a `load_strategy` for each stream and sends it in the `SCHEMA`
message. The loader uses it to decide how to load the stream. The following table
lists the sources in order of priority:

| Priority | Source                                      | Example                                                                                            |
| -------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1        | Explicit YAML `extract.table.load_strategy` | `load_strategy: append`                                                                            |
| 2        | `--full-refresh` CLI flag                   | Always `full_refresh`                                                                              |
| 3        | Inference from resource config              | file `incremental_append` → `append`; incremental + PKs → `merge`, incremental + no PKs → `append` |
| 4        | Default                                     | `full_refresh` (non-incremental resources)                                                         |

Most resources need no explicit `load_strategy`: the extractor infers it from the
`incremental` and `primary_key` settings.

For Snowflake, a `full_refresh` resource that uses the default
`schema_behavior: evolve` repairs a drifted destination table before loading.
`strict` fails on drift, and `freeze` leaves the physical schema unchanged. Other
destinations keep their own schema behavior. `full_refresh` is still a
truncate-and-load operation for the stream's rows.

## State

The extractor stores bookmarks in `.extractor/state.json`, keyed as
`integration/resource`. A `for_each` iteration adds `#PARTITION` to the key so that
each iteration keeps its own cursor. The commands handle state as follows:

- `run` emits `STATE` for incremental resources, but it saves state only when you
  pass `--advance-state`.
- A run with `--limit` is always a preview and never saves state, even with
  `--advance-state`.
- `topup` emits `STATE` but saves it only when you pass `--advance-state`.
- `lookup` doesn't use state.
- Relative durations, such as `2h` and `1d`, work only for timestamp cursors. Integer
  and number cursors need absolute values.

To save the `STATE` messages of an earlier run, commit them explicitly:

```bash
dogsled extract commit-state \
  --integration github \
  --capture-file ./.extractor/captured-state.jsonl
```

`dogsled pipeline` uses the same step for runs that load into several destinations:
it commits state after every loader succeeds. This step cannot save the state of a file
source, whose `STATE` messages leave out the files it read, so for a file source the
pipeline commits a private file that the extractor writes instead.

### State backends

To choose where the extractor keeps bookmarks, pass `--state-backend` or set
`DOGSLED_STATE_BACKEND`. The following table lists the backends:

| Backend              | URL form                                             | When to use                                                                               |
| -------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Local file (default) | Omitted, `file://PATH`, or a path inside the project | Laptops and long-lived VMs, where the file system outlives the run                        |
| HTTP(S)              | `https://host/path` or `http://host/path`            | Short-lived containers, such as Cloud Run jobs, Kubernetes batch jobs, and GitHub Actions |

An HTTP backend follows this contract:

- `GET <url>` returns the full `ExtractorState` JSON. A `404` means that no state
  exists yet.
- `PUT <url>` writes the full state. `If-Match` and `ETag` provide optimistic
  concurrency. A `412` counts as a transient error that can be retried.
- Status codes map to the extractor's error types: `5xx`, `429`, and `412` are
  transient and can be retried. `401` and `403` are configuration errors and other
  `4xx` codes are data errors; both fail immediately. Network, DNS, and TLS failures
  are transient.

To authenticate to an HTTP backend, follow these rules:

- `--state-auth-env VAR`, or `DOGSLED_STATE_AUTH_ENV`, names an environment variable
  that holds a bearer token. The extractor sends it as `Authorization: Bearer <value>`
  on every request and strips carriage returns and line feeds from it. A variable
  that is set but empty is an error.
- The extractor refuses to send a token over cleartext `http://` to a public host.
  Use `https://` for authenticated backends.
- The extractor rejects a backend whose host is private, loopback, or link-local,
  unless you set `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1`, the setting that the
  extractor also uses for VPN and on-premises hosts. Only those hosts can receive a
  token over `http://`.
- A file backend path must stay inside the project folder.

The following example runs `dogsled extract run` with a self-hosted state backend:

```bash
DOGSLED_STATE_BACKEND=https://state.example.com/api/dogsled/state \
DOGSLED_STATE_AUTH_ENV=DOGSLED_RUN_TOKEN \
DOGSLED_RUN_TOKEN=STATE_SERVICE_TOKEN \
dogsled extract run --integration linear --advance-state
```

Replace `STATE_SERVICE_TOKEN` with a bearer token that your state service accepts.

`@bobsled-inc/protocol` exports the HTTP contract as `STATE_BACKEND_PATH`,
`STATE_BACKEND_CONTRACT_VERSION`, `StateBackendErrorResponse`, and
`isStateBackendErrorResponse`, so that Dogsled and other state services share one
definition.

## Development

To build the package from a source checkout, run the following commands from the
repository root:

```bash
pnpm install
pnpm --filter @bobsled-inc/extractor build
```

## Related documentation

- [Extract from an API](../../docs/guides/extract-from-an-api.md): authentication,
  pagination, and incremental loads.
- [Use library integrations](../../docs/guides/use-library-integrations.md): run,
  customize, or generate integrations.
- [Project files](../../docs/reference/project-files.md): every field of integration
  and resource files.
- [Protocol](../../docs/reference/protocol.md): the messages that the extractor writes.
