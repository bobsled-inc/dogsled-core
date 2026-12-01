# Entity graph

The entity graph resolves records from several sources into one entity each, such as
one customer, one company, or one contact. This guide resolves two lists of customers
into one, and then reads, queries, and serves the result.

The entity graph finds candidate pairs, scores them, merges the confident ones, queues
the uncertain ones for review, and builds a profile with a stable ID for every entity.
You can query the profiles with SQL, read them through a generated TypeScript SDK, or
serve them to applications and agents.

## Before you begin

- Complete [Build models](build-models.md). The examples continue its `shop` project,
  which has the `warehouse` integration and the `runner.mjs` module.
- Install Dogsled locally, as Get started does, not globally. The `runner.mjs` module
  imports `@bobsled-inc/dogsled/connections`, and Node.js doesn't resolve that import
  from a global installation.

## Create two customer lists

The CRM and the billing system both know Ada Labs, with different capitalization and
spacing in the email address. To create the two lists, follow these steps:

1. Create the `raw.crm_contacts` and `raw.billing_accounts` tables and the
   `entity_graph` schema:

   ```bash
   dogsled query "CREATE OR REPLACE TABLE raw.crm_contacts AS SELECT * FROM (VALUES ('c1','Ada Labs','Ada@AdaLabs.example'), ('c2','Grace Corp','ops@grace.example')) t(contact_id, name, email); CREATE OR REPLACE TABLE raw.billing_accounts AS SELECT * FROM (VALUES ('b1','Ada Labs Ltd','ada@adalabs.example '), ('b2','Linus Ltd','billing@linus.example')) t(account_id, name, email); CREATE SCHEMA IF NOT EXISTS entity_graph" \
     --db-path .dogsled/dogsled.duckdb
   ```

1. Declare the CRM table as a source in `sources/crm_contacts.yml`:

   ```yaml
   spec_version: '0.2'
   type: source
   name: crm_contacts
   source_type: warehouse_table
   connection: warehouse
   table: raw.crm_contacts
   schema:
     columns:
       - { name: contact_id, type: VARCHAR }
       - { name: name, type: VARCHAR }
       - { name: email, type: VARCHAR }
   ```

1. Declare the billing table as a source in `sources/billing_accounts.yml`:

   ```yaml
   spec_version: '0.2'
   type: source
   name: billing_accounts
   source_type: warehouse_table
   connection: warehouse
   table: raw.billing_accounts
   schema:
     columns:
       - { name: account_id, type: VARCHAR }
       - { name: name, type: VARCHAR }
       - { name: email, type: VARCHAR }
   ```

## Describe how to resolve them

A resolution spec lists the inputs, how to clean fields before Dogsled compares them,
how to find candidate pairs (blocking), how to score the pairs, and the thresholds for
merging. Cleaned fields get a `standardized_` prefix.

To describe how to resolve the customers, create
`entity-graph/Customer_resolution.yml`:

```yaml
spec_version: '0.2'
name: Customer
type: resolution
description: One customer per company across the CRM and billing.
inputs:
  - ref: warehouse.crm_contacts
    role: internal
    id_fields: [contact_id]
  - ref: warehouse.billing_accounts
    role: internal
    id_fields: [account_id]
standardize:
  - field: email
    transforms: [lowercase, trim]
blocking:
  rules:
    - name: email_block
      key: standardized_email
deterministic_rules:
  - name: exact_email
    conditions:
      - field: standardized_email
        operator: exact
        both_not_null: true
    action: auto_merge
    confidence: 1.0
scoring:
  method: weighted_features
  features:
    - field: standardized_email
      algorithm: exact
      weight: 1.0
thresholds:
  auto_merge: 0.95
  review: 0.6
  auto_reject: 0.4
profile:
  display_name:
    field: name
    source_precedence: [warehouse.crm_contacts, warehouse.billing_accounts]
  attributes:
    - field: email
```

Scoring also offers fuzzy algorithms, such as `jaro_winkler`, and the transforms
include `strip_legal_suffixes`, `strip_www`, `digits_only`, and others. A pair that
scores at least `review` but less than `auto_merge` goes to a review queue. For every
field, see the [Entity graph authoring guide](../reference/advanced/entity-graph-authoring-guide.md).

## Build the graph

`dogsled entity-graph build` runs resolution, clustering, and profiles for one or more
entities. It writes its tables to the schema that you pass, and starts each table name
with the entity name.

To validate the spec, build the graph, and query the profiles, run the following
commands:

```bash
dogsled entity-graph resolve validate Customer
dogsled entity-graph build Customer --runner ./runner.mjs --dialect duckdb --schema entity_graph
dogsled query "SELECT display_name, source_diversity FROM entity_graph.customer__entity_profile ORDER BY display_name" \
  --db-path .dogsled/dogsled.duckdb
```

The output is similar to the following:

```text
✔ Customer (2 inputs, 1 blocking rules)
✔ Validated 1 resolution spec(s).
...
display_name	source_diversity
Ada Labs	2
Grace Corp	1
Linus Ltd	1
```

Four records became three customers. Ada Labs comes from both systems, and its
display name comes from the CRM, because the CRM is first in `source_precedence`.
Other tables in the schema hold the candidate pairs, the pair scores, the clusters,
the review queue, a crosswalk from each source record to its entity, and an audit log.
To count the rows in the tables that all entities share, run
`dogsled entity-graph status --runner ./runner.mjs --dialect duckdb`.

Each entity keeps its `entity_id` across rebuilds and when new records arrive, so that
downstream tables can join on it. When entities merge, only the oldest `entity_id`
survives, and each other ID becomes an active alias of it in the
`customer__entity_id_aliases` table. When a reviewed split separates records again,
the ID stays with the part that holds the anchor record, and a part whose ID became an
alias can take that ID back. For more information, see
[Entity graph stable entity IDs](../reference/advanced/entity-graph-stable-entity-ids.md).

## Read an entity

To read one entity, look up its ID and pass the ID to `dogsled entity-graph get`:

```bash
ID=$(dogsled query "SELECT entity_id FROM entity_graph.customer__entity_profile WHERE display_name = 'Ada Labs'" \
  --db-path .dogsled/dogsled.duckdb --yaml | sed -n 's/.*entity_id: //p')
dogsled entity-graph get --entity Customer --id "$ID" \
  --runner ./runner.mjs --dialect duckdb --schema entity_graph --json
```

The output is similar to the following:

```text
"entity_type": "Customer",
...
"email": "ada@adalabs.example",
"crm_contacts_id": "c1",
"has_crm_contacts": true,
"billing_accounts_id": "b1",
"has_billing_accounts": true,
...
"trust_band": "trusted"
```

The result has the golden record (`profile`), quality scores, and a crosswalk entry
for each source record.

To find the entity that a new record belongs to, run
`dogsled entity-graph match --entity Customer --input record.json` with the same
`--runner`, `--dialect`, and `--schema` flags. The record must include the primary
key of one of the inputs, such as `contact_id`. By default, the command only looks the
record up. `--mode assign` and `--mode stage` write the match.

## Generate a typed SDK

To generate a TypeScript SDK for the entities in the project, run
`dogsled sdk generate`:

```bash
dogsled sdk generate --lang ts --out ./generated/dogsled-sdk
```

The output is similar to the following:

```text
Generated 5 TypeScript file(s) from 1 entity type(s).
```

The SDK has a typed client for each entity, with `findBy(...)`, `withDocuments()`,
`withRelationship(...)`, `all()`, and `first()`. The SDK doesn't connect to a database
itself. Your application passes it a `DogsledEntityExecutor`, an object that runs the
requests. For more information, see [SDK generation](../reference/advanced/sdk-codegen.md).

## Serve entities to agents

Dogsled can serve the entity graph over HTTP and over the Model Context Protocol
(MCP). Both servers read the tables through the runner module.

To serve the entities over HTTP, run `dogsled entity-graph serve` with a port:

```bash
dogsled entity-graph serve --port 8787 --runner ./runner.mjs --dialect duckdb --schema entity_graph
```

The server answers `GET /healthz`, `GET /openapi.json`, `GET /entities/ENTITY` (a
search), `GET /entities/ENTITY/ID`, `GET /entities/ENTITY/ID/relationships`, and
`POST /entities/ENTITY/match`. It doesn't check who is calling, so it binds to
`127.0.0.1`. To bind another address, pass `--allow-remote` and set
`DOGSLED_ENTITY_GRAPH_ALLOW_REMOTE=1`. Match requests only look records up unless you
pass `--allow-writes`, which allows the `assign` and `stage` modes.

To serve the entities to an MCP client over standard input and output, run
`dogsled mcp serve`:

```bash
dogsled mcp serve --transport stdio --principal-id PRINCIPAL_ID --runner ./runner.mjs \
  --dialect duckdb --schema entity_graph
```

Replace `PRINCIPAL_ID` with the ID of the principal that every tool call runs as.

The MCP server offers the `entity_search`, `entity_get`, `entity_match`,
`entity_relationships`, `entity_explain`, and `read_source` tools. `read_source`
returns document and chunk rows with citations. Reads without a principal need both
`--allow-unfiltered` and `DOGSLED_MCP_ALLOW_UNFILTERED=1`. For more information, see
[MCP read_source](../reference/advanced/mcp-read-source.md).

## Other entity graph commands

The following table lists the other `dogsled entity-graph` commands:

| Command                                                                                             | What it does                                                                                                                                           |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolve init`, `scaffold`, `quickstart`                                                            | Create starter specs.                                                                                                                                  |
| `fixtures`                                                                                          | List or copy the bundled example fixtures.                                                                                                             |
| `resolve compile`, `run`, `cluster`, `review`, `profile`, `estimate`, `inspect`, `report`, `status` | Compile, run, or inspect each resolution stage on its own.                                                                                             |
| `review export`, `apply`, `list`, `show`, `decide`, `unmerge`, `feedback`                           | Work through the review queue in CSV, JSON, or YAML.                                                                                                   |
| `survivorship`                                                                                      | Rules that pick each golden-record attribute from the best source.                                                                                     |
| `truthset`                                                                                          | Labeled pairs that score the resolution and tune its thresholds.                                                                                       |
| `suggest thresholds`                                                                                | Propose thresholds from truthset labels.                                                                                                               |
| `mentions`                                                                                          | Find entity mentions in document chunks and link them to entities. See [Mention extraction](../reference/advanced/mention-extraction.md).              |
| `relationships`, `relate`, `object`                                                                 | Relationships between entities, extracted from documents or declared. See [Relationship extraction](../reference/advanced/relationship-extraction.md). |
| `explain`, `lineage`, `audit`                                                                       | Why an entity looks the way it does, where each attribute came from, and the audit log.                                                                |
| `forget`                                                                                            | Remove a source record from every entity graph table.                                                                                                  |
| `pii`, `policy`                                                                                     | Scan for personal data and suggest policies; validate and evaluate policy specs.                                                                       |
| `activate`                                                                                          | Send entity records to external systems through action specs. `dogsled activate` is the same command.                                                  |
| `agent`                                                                                             | One-shot tasks for coding agents: triage, review batches, survivorship refreshes, truthset regressions, and onboarding.                                |
| `diff`                                                                                              | Compare entity graph specs with a Git ref.                                                                                                             |

For every flag, see the [CLI reference](../reference/cli.md#dogsled-entity-graph).

## What's next

- [Entity graph authoring guide](../reference/advanced/entity-graph-authoring-guide.md):
  every field of a resolution spec.
- [Mention extraction](../reference/advanced/mention-extraction.md): link entities to
  the documents that mention them.
- [Relationship extraction](../reference/advanced/relationship-extraction.md): extract
  relationships between entities from documents.
- [SDK generation](../reference/advanced/sdk-codegen.md): generate and use the typed
  SDK.
