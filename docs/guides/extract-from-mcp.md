# Extract from MCP servers

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server exposes tools
that return data. Dogsled can call those tools as resources and load their results like
any other source. This guide shows how to describe an MCP server, write resources for
its tools, and extract their results.

The examples assume that the MCP project's `everything` reference server runs at
`https://mcp.example.com/mcp`. Its `get-structured-content` tool returns simulated
weather for a city.

## Before you begin

- Install Dogsled. The commands in this guide are written as `dogsled`. If you installed
  Dogsled in a project folder, as [Get started](../getting-started.md) does, run them as
  `npx dogsled`.
- Make sure that Dogsled can reach your MCP server over HTTPS.

## Describe the server

An MCP integration uses `spec_version: '2'` and lists one or more transports. To
describe a server that speaks MCP over HTTPS, create `integrations/everything.yml`:

```yaml
spec_version: '2'
type: source
name: everything
description: The MCP reference server
transports:
  - id: mcp
    type: mcp_http
    url: https://mcp.example.com/mcp
default_transport: mcp
```

An `mcp_http` transport takes an optional `auth` block of type `none`, `bearer`,
`api-key`, or `oauth2` with client credentials. It also takes `headers`, `timeout_ms`,
`retry`, and `rate_limit`. The URL must use HTTPS.

To list the server's tools, run the following command:

```bash
dogsled extract mcp list-tools everything
```

The output is similar to the following:

```text
echo	Echoes back the input string
...
get-structured-content	Returns structured content along with an output schema for client data validation
get-sum	Returns the sum of two numbers
...
```

## Scaffold resources

To write a resource file for each tool that reads data, run the following command:

```bash
dogsled extract mcp discover everything --write
```

The command writes the files under `resources/everything/`. It writes a file only for a
tool that looks read-only: a tool that the server marks with `readOnlyHint: true`, or
one whose name starts with `list_`, `search_`, `get_`, `find_`, `query_`, `read_`, or
`fetch_`. It skips a tool that the server marks as not read-only, and a tool whose name
starts with a prefix such as `create_`, `update_`, or `delete_`.

To learn a tool's output shape, the command reads the tool's output schema. When a tool
has no output schema, the command calls it one time with no arguments. To stop it from
calling tools, pass `--no-dry-run`. The command doesn't replace an existing file unless
you pass `--overwrite`.

Each scaffold has a `_scaffold_metadata` block that marks it for review, and validation
warns about the block until you remove it. Review and edit each scaffold before you use
it.

## Describe a resource

An MCP resource names the tool, its arguments, and how to map the result. Create
`resources/everything/weather.yml`:

```yaml
type: resource
name: weather
description: Simulated weather for one city
via: mcp
tool:
  tool_name: get-structured-content
  arguments:
    location: ${{ input.location }}
input:
  location:
    type: string
    default: Chicago
output:
  temperature: { type: number, path: $.temperature }
  conditions: { type: string, path: $.conditions }
  humidity: { type: number, path: $.humidity }
extract:
  record_path: $
```

`via` names the transport. A resource that sets `via` can't also set `spec_version` or
`integration`.

To extract the weather for Chicago, load it into DuckDB, and query it, run the following
commands:

```bash
dogsled extract run --integration everything weather --input location=Chicago --quiet \
  | dogsled load run --dest duckdb --db-path mcp.duckdb
dogsled query "SELECT temperature, conditions, humidity FROM weather" --db-path mcp.duckdb
```

The output is similar to the following:

```text
[loader] weather: loaded 1 rows
...
temperature	conditions	humidity
36	Light rain / drizzle	82
```

For tools that return pages of results, `extract.pagination` supports `mcp_cursor`,
`mcp_offset`, and `mcp_page_number`.

## Preview a tool's result

To call one tool with no arguments and print its result or error, run the following
command:

```bash
dogsled extract mcp verify-redaction everything --tool TOOL_NAME
```

Replace `TOOL_NAME` with the name of a tool from `list-tools`.

Before it prints the result, the command masks values that look like secrets, tokens, or
email addresses, as `discover` does when it calls tools. `dogsled extract run` doesn't
mask the records that it loads.

## Use a local server

A server that runs as a local process (`type: mcp_stdio`) can run only reviewed commands,
because a command line can run any program. Dogsled allows only the BigQuery and
Snowflake MCP servers that the `bigquery` and `snowflake` library integrations use. To
use any other local server, serve it over HTTPS and connect to it with an `mcp_http`
transport. An MCP server on your own machine or network also needs
`DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1`.

`dogsled mcp` is a shortcut for `dogsled extract mcp`. It also has `dogsled mcp serve`,
which runs Dogsled itself as an MCP server. For more information, see
[Entity graph](entity-graph.md#serve-entities-to-agents).

## What's next

- [Extract from an API](extract-from-an-api.md): extract from a REST API, with
  authentication, pagination, and incremental loads.
- [Use library integrations](use-library-integrations.md): run ready-made integrations,
  including some that read through MCP servers.
- [Load data](load-data.md): load the results into PostgreSQL, Snowflake, BigQuery, or
  another destination.
