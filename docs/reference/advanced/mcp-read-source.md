# MCP read_source tool

<!-- last-reviewed: 2026-11-30 -->

Dogsled serves its documents to agents through the Model Context Protocol (MCP). The
`read_source` tool returns rows from a project's `<resource>__documents` and
`<resource>__chunks` tables with citation metadata, and every call needs a principal.
This page is for developers who build agents or retrieval pipelines on Dogsled data.

This page covers Dogsled as an MCP server, with agents as clients. To extract data from
other MCP servers, see [Extract from MCP servers](../../guides/extract-from-mcp.md).

## Before you begin

- Load documents and chunks with `format: document` ingest, which writes the
  `<resource>__documents` and `<resource>__chunks` tables.
- Decide how to turn a principal into row-level filtering in your warehouse, such as a
  SQL `WHERE` clause that checks the `__acl` table or similar columns.

## Serve tools from the CLI

The `dogsled mcp serve` command serves MCP tools over standard input and output. It
answers the `initialize`, `tools/list`, and `tools/call` JSON-RPC methods. To start
it, run the following command:

```bash
dogsled mcp serve --transport stdio --runner ./runner.js --principal-id PRINCIPAL_ID
```

Replace `PRINCIPAL_ID` with the identity that every tool call runs as. To attach
groups to that principal, add `--principal-groups` with a comma-separated list.

The command serves `read_source`. When the project has entity graph specs, it also
serves the read-only `entity_search`, `entity_get`, `entity_match`,
`entity_relationships`, and `entity_explain` tools. Pass `--schema` to choose the
entity graph schema.

The CLI's `read_source` reads only the project's declared source tables, and returns
up to 100 rows unless the request sets `limit`. The CLI doesn't register a permission
adapter, so `read_source` calls fail with `PermissionsNotConfigured` unless you turn on
unfiltered mode. For more information, see [Unfiltered mode](#unfiltered-mode).

The `mcp serve` command reports errors as JSON-RPC errors: validation errors, which
have exit code 2, use code `-32602`, and other errors use `-32000`.

## Read sources from your own server

To serve `read_source` with your own permission checks, use the
`@bobsled-inc/dogsled/mcp` module. Supply the allowlist of declared source tables, a
permission adapter, and a fetcher:

```ts
import { DogsledMcpServer, readSource } from '@bobsled-inc/dogsled/mcp';

const server = new DogsledMcpServer({ allowedSourceTables: new Set(['support_docs__chunks']) });

server.registerPermissionAdapter({
  name: 'source-acl',
  appliesTo: ({ sourceTable }) => sourceTable === 'support_docs__chunks',
  filter: (rows, { principal }) => filterRowsByAcl(rows, principal),
});

const result = await readSource(
  {
    server,
    principal: { principal_id: 'user_123', groups: ['revops'] },
    fetcher: ({ input, principal }) => queryRowsForPrincipal(input, principal),
  },
  {
    source_table: 'support_docs__chunks',
    limit: 10,
  }
);

console.log(result.result.rows[0].data);
console.log(result.citations);
```

The server checks the principal, the allowlist, and the applicable adapter before it
calls the fetcher. After the fetch, the adapter filters the returned rows.

## Request shape

A `read_source` request has the following shape:

```ts
interface ReadSourceInput {
  source_table: string; // e.g. 'support_docs__chunks'
  limit?: number;
  cursor?: string; // opaque; returned by the previous response
}
```

`read_source` validates the request before it reaches your fetcher:

- `source_table` must be one to three dot-separated names, each matching
  `[A-Za-z_][A-Za-z0-9_]*`, optionally all in double quotes or all in backticks. The SQL
  builders use the same identifier check, so a fetcher never sees an injection attempt.
- `limit` must be an integer from 1 to 1,000.
- `cursor` must be a string of at most 4,096 bytes, without control characters.

## Response shape

The tool returns rows of the following shape:

```ts
interface ReadSourceOutput {
  rows: Array<{
    data: Record<string, unknown>;
    citation?: Citation;
  }>;
  next_cursor?: string;
}

interface Citation {
  document_id: string;
  document_version_id: string;
  source_uri: string;
  title?: string;
  chunk_id?: string;
  chunk_index?: number;
  page_start?: number;
  page_end?: number;
  section_path?: string;
  event_time?: string;
  mention_id?: string;
  resolved_entity_id?: string;
  acl_principals: string[];
  source_grant_types: string[];
}
```

`read_source` adds a citation to each row when the table name ends in `__documents` or
`__chunks`. Rows from other tables get no citation. If a row lacks `document_id`,
`document_version_id`, or `source_uri`, the row gets no citation at all instead of
one with empty strings. `read_source` fills `title`, and `chunk_id` and `chunk_index`
for chunk tables. It leaves the other optional fields out and sets `acl_principals` and
`source_grant_types` to empty arrays.

The response envelope also has a `permissions` object, a `citations` array with the
rows' citations, and a `routing_metadata` object. For `read_source`, `routing_metadata`
is always `{ resolved_via: 'direct', cache_hit: false, embedding_available: false }`.
The `resolved_via` field can also be `fts`, `vector`, or `mention_join`.

## Principals and permissions

`read_source` makes the following separate checks:

- **Principal required.** By default, `read_source` rejects a request without a
  non-empty `principal_id`, so that unauthenticated requests never reach your data.
- **Source permission.** The source table must be in the server's allowlist. Outside
  unfiltered mode, a registered permission adapter must also apply to the table.
  Otherwise, the request fails with `PermissionsNotConfigured`, even when it has a
  principal.

Row filtering happens in the permission adapter, in your fetcher, or in both. The
`permissions` object in each response reports what happened:

| `permissions` value                                         | Meaning                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------- |
| `{ "enforced": true, "adapter": "NAME" }`                   | The named adapter filtered the rows.                            |
| `{ "enforced": false, "reason": "no_adapter_registered" }`  | No adapter is registered. This happens in unfiltered mode.      |
| `{ "enforced": false, "reason": "adapter_does_not_apply" }` | No adapter applied, or the unfiltered request had no principal. |

The CLI has no built-in row filter, so it denies reads by default. Its unfiltered mode
still restricts reads to the current project's declared source tables.

## Fail-closed default

By default, the server rejects every request without a principal:

```ts
import { DogsledMcpServer } from '@bobsled-inc/dogsled/mcp';

const server = new DogsledMcpServer();
server.requirePrincipal(null);
// throws CommandError(2):
//   PermissionsNotConfigured: every MCP tool call requires a principal. ...
```

Run production deployments that connect non-public data with enforcement on. The
server checks that a principal is present and runs registered permission adapters, but
your fetcher still turns the `principal` into row-level filtering at the warehouse or
API boundary. The fetcher's signature, `({ input, principal }) => ...`, always passes
the principal, so a fetcher can't miss it by accident.

## Unfiltered mode

For a single-tenant demo, a public-data preview, or local development, you can turn
off the principal and permission checks. Unfiltered mode needs both of the following:

1. Construct the server with `allowUnfiltered: true`, or pass `--allow-unfiltered` to
   `dogsled mcp serve`.
1. Set the environment variable `DOGSLED_MCP_ALLOW_UNFILTERED=1`.

The following example turns on unfiltered mode in code:

```ts
const server = new DogsledMcpServer({
  allowUnfiltered: true,
  allowedSourceTables: new Set(['support_docs__chunks']),
});
// AND set DOGSLED_MCP_ALLOW_UNFILTERED=1 in the environment.
```

If you set only one of the two, the constructor throws `CommandError(2)`. Requiring two
separate settings makes it hard to turn on unfiltered mode by accident.

In unfiltered mode, the following rules apply:

- The server sends a warning on every request to the `onWarn` callback that you pass to
  the `DogsledMcpServer` constructor. Without the callback, it logs nothing.
- A request without a principal reaches the fetcher with `principal: null`. The
  fetcher contract requires a fetcher that receives `null` to log its own warning on its
  first call. A fetcher that passes data through silently breaks the contract.

> [!WARNING]
> Unfiltered mode doesn't enforce permissions. Connect only public or single-tenant
> data while it's on.

## Choose between the SDK and read_source

The following table shows which interface fits each need:

| Need                                                              | Use                    |
| ----------------------------------------------------------------- | ---------------------- |
| Typed entity profiles + filters + relationship traversal          | Generated SDK          |
| Document / chunk rows with citations for retrieval-style agents   | MCP `read_source`      |
| Raw SQL exploration of `__entity_profile` / `__document_mentions` | Direct warehouse query |

Many applications use both: the generated SDK for structured queries, such as
`dogsled.entity.customer.findBy(...)`, and `read_source` for agent tools that need raw
chunks to ground a response.

## Write a fetcher

A fetcher is a single async function with three jobs:

1. Filter by access control, using the `principal`. Outside unfiltered mode, the server
   has already checked that the principal isn't `null`.
1. Turn the `input` (table name, limit, and cursor) into a warehouse query.
1. Return `{ rows, next_cursor? }`. Each row is a `Record<string, unknown>` shaped like
   the underlying table. The server adds a `Citation` for document and chunk tables.

The following fetcher filters rows by an `acl_principals` column in PostgreSQL:

```ts
import type { RowFetcher } from '@bobsled-inc/dogsled/mcp';

let warnedUnfiltered = false;
const warn = (message: string) => process.stderr.write(`[warn] ${message}\n`);

const fetcher: RowFetcher = async ({ input, principal }) => {
  if (!principal) {
    if (!warnedUnfiltered) {
      warnedUnfiltered = true;
      warn('principal is null; running unfiltered fetch path');
    }
    return { rows: [] };
  }
  const sql = `
    SELECT *
    FROM ${input.source_table} t
    WHERE t.acl_principals && $1::text[]
    LIMIT $2
  `;
  const rows = await pool.query(sql, [
    [principal.principal_id, ...(principal.groups ?? [])],
    input.limit ?? 50,
  ]);
  return { rows: rows.rows };
};
```

The `__acl` table stores the access-control evidence that ingest captures. Dogsled
doesn't enforce it: use the `principal` to filter against the access-control columns
that your sources expose, or join against `__acl` yourself. Host applications implement
enforcement, role hierarchies, and approval workflows.

## Cursors

`next_cursor` is opaque. Your fetcher decides what goes into it, and clients pass it
back unchanged. A common pattern is to embed the last row's primary key and the table
name. The server doesn't interpret the cursor.

## Errors

Errors at the MCP boundary use the Dogsled exit codes:

| Exit code | When                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `2`       | Missing principal outside unfiltered mode. Half-configured unfiltered mode. Invalid `source_table`, `limit`, or `cursor`. Undeclared source table. No applicable permission adapter. |
| `1`       | The fetcher threw an error, or the runner failed.                                                                                                                                    |

`read_source` raises the validation errors as `CommandError` objects, so that callers
get a clean error instead of a stack trace.

## Health checks

`dogsled doctor` includes the `mcp.unfiltered_in_production` check. The check fails
when `DOGSLED_MCP_ALLOW_UNFILTERED=1` is set and `NODE_ENV` is `production`, and warns
when the variable is set in any other environment. To run the check before you deploy,
run the following command:

```bash
dogsled doctor --json
```

## Versioning

The `Citation` shape changes only by addition: a new optional field is a minor change,
and a rename is a major change. The `routing_metadata.resolved_via` values can grow in
minor releases, so clients should treat an unknown value as `direct`.

## See also

- [Entity graph](../../guides/entity-graph.md): the full workflow from ingest to the
  typed SDK.
- [Mention extraction](mention-extraction.md): how document chunks become links to
  resolved entities.
- [SDK generation](sdk-codegen.md): the typed alternative to `read_source` for
  structured queries.
- [Embeddings and AI providers](../../guides/embeddings-and-ai.md): the model roles and
  budgets that govern any AI calls on top of `read_source`.
