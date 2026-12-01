# Entity graph and typed SDK

This example shows the shape of an application built on an entity graph: customers,
deals, and documents resolved into one graph, document text linked to the resolved
entities, and a typed SDK that queries the result. It runs against a local DuckDB
database and needs no warehouse credentials.

## What the example shows

The goal is to resolve customers, deals, and documents into one entity graph, link
unstructured chunks such as PDFs and transcripts to the resolved entities through
mention extraction, and query the result from typed application code with `_quality`
scores on every profile. The following table shows where each capability appears:

| Capability                               | Where it appears                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Cross-source entity resolution           | Resolution specs for `Customer`, `Deal`, and `Document`, and the `__entity_profile` table, which the local runner seeds. |
| Unstructured to structured linking       | `__document_mentions` rows attach chunk evidence to `resolved_entity_id`.                                                |
| Declared relationships with no orphans   | `customer_has_deal` traversal through `.withRelationship()`.                                                             |
| Document-derived relationships           | `relationships extract --fallback compromise`, and then `relationships compact`.                                         |
| Quality scoring on every result          | `acme.profile._quality.{confidence,freshness_age_seconds,...}`.                                                          |
| Typed application code                   | A branded `CustomerId` type and strict `findBy` filter shapes.                                                           |
| An SDK backed by an executor, no driver  | The `DogsledEntityExecutor` that the application supplies.                                                               |
| Review queue for low-confidence mentions | The `mentions review export` columns.                                                                                    |

In a full pipeline, `dogsled entity-graph resolve run`, `cluster`, and `profile` build
`__entity_profile`. In this example, the runner seeds the profile tables from
`fixtures/seed.sql`, so the walkthrough doesn't run those commands.

## Before you begin

- Clone the Dogsled Core repository and set it up with `pnpm run setup`. This example
  runs only from a source checkout: `runner.js` imports an internal workspace package,
  and the last step uses `pnpm exec tsx`.
- Install Node.js 24 or later and pnpm.

The extraction commands use the `compromise` fallback, so they need no LLM
credentials.

## Run the example

To run the whole example, run the walkthrough script from this folder:

```bash
./walkthrough.sh
```

The script validates the entity graph specs, extracts mentions with the `compromise`
fallback, runs relationship extraction and compaction, generates the SDK, and runs a
typed SDK query against the seeded DuckDB data.

### Run the commands yourself

To run the same flow without the script, follow these steps in this folder:

1. Start from a fresh database. The runner seeds `.tmp/` on first use, and each run of
   `mentions extract` stores its mentions again:

   ```bash
   rm -rf .tmp
   ```

1. Validate the resolution specs:

   ```bash
   dogsled entity-graph resolve validate Customer Deal Document --json
   ```

   Entity names match the `name` field of each spec, including its capital letter.

1. Extract mentions from the documents, and then export the mentions that need review:

   ```bash
   dogsled entity-graph mentions extract Customer \
     --runner ./runner.js \
     --schema entity_graph \
     --fallback compromise \
     --json
   mkdir -p review
   dogsled entity-graph mentions review export \
     --runner ./runner.js \
     --schema entity_graph \
     --csv \
     > ./review/document_mentions.csv
   ```

   The fallback links each of the 20 customer names to its profile by exact match, one
   per chunk. The review export holds the one span it can't resolve,
   `Project Atlas data-`.

1. Extract relationships from the documents, and export the relationship evidence:

   ```bash
   dogsled entity-graph relationships extract Customer \
     --runner ./runner.js \
     --schema entity_graph \
     --fallback compromise \
     --json
   dogsled entity-graph relationships review export \
     --runner ./runner.js \
     --schema entity_graph \
     --all \
     --limit 3 \
     --yaml \
     > ./review/relationship_decisions.yml
   ```

   Relationship extraction reads only the mentions that resolved to an entity. Here it
   writes 20 `document_mentions_customer` evidence rows, one for each resolved mention.
   Fallback evidence comes from exact name matches, so each row has confidence 1 and
   starts as `auto_merge`. Without `--all`, the export lists only rows that still need a
   decision, so it would be empty. `--limit 3` keeps the file short.

1. Set the decision for each row to `confirm`, `reject`, `supersede`, or `conflicted`.
   `review apply` exits with code 2 if a row still says `auto_merge`. To confirm all
   three rows, run:

   ```bash
   sed -i.bak 's/decision: "auto_merge"/decision: "confirm"/' ./review/relationship_decisions.yml
   ```

   Then apply the decisions and compact the evidence. `review apply` reports
   `"applied": 3`, and `compact` writes 10 relationships to `__entity_relationship`:

   ```bash
   dogsled entity-graph relationships review apply ./review/relationship_decisions.yml \
     --runner ./runner.js \
     --json
   dogsled entity-graph relationships compact \
     --runner ./runner.js \
     --schema entity_graph \
     --json
   ```

1. Generate the TypeScript SDK in the example folder, and then verify SDK calls
   against the seeded local graph:

   ```bash
   dogsled sdk generate --lang ts --out ./generated/dogsled-sdk --json
   pnpm exec tsx src/verify.ts
   ```

## Query the graph from application code

The following TypeScript shows how application code uses the generated SDK:

```ts
import { createDogsledClient, type DogsledEntityExecutor } from './generated/dogsled-sdk/index.js';

const executor: DogsledEntityExecutor = {
  async find(request) {
    // request looks like:
    //   {
    //     entity: 'Customer',
    //     filter: { domain: 'acme.com' },
    //     includes: { documents: true, relationships: ['customer_has_deal'] },
    //     limit: 1,
    //   }
    return queryDogsledEntityGraph(request);
  },
};

const dogsled = createDogsledClient(executor);

const acme = await dogsled.entity.Customer.findBy({ domain: 'acme.com' })
  .withDocuments()
  .withRelationship('customer_has_deal')
  .first();

if (acme) {
  renderAccountPage({
    customer: acme.profile,
    documents: acme.documents,
    quality: acme.profile._quality, // confidence, freshness_age_seconds, source_diversity, profile_coverage
  });
}
```

The executor returns `Array<EntityFindResult>`. The `.first()` method is shorthand for
`.limit(1).all()`, and it returns `null` instead of an empty array.

## Mention review queue

The CSV that `mentions review export` writes starts with the standard review columns,
`review_id`, `decision`, and `confidence`, followed by mention-specific columns:

```csv
review_id,decision,confidence,mention_id,chunk_id,document_id,entity_type,entity_name,resolved_entity_id,resolution_method,notes
m_001,human_review,0.72,m_001,c_001,d_001,company,Acme,customer_123,llm_disambiguation,"{""review_flag"":true}"
```

To read the queue from a script or a coding agent, use `--json` or `--yaml`. Use CSV
for review in a spreadsheet.

## What's next

- [Entity graph](../../docs/guides/entity-graph.md): build an entity graph for your
  own data.
- [Mention extraction](../../docs/reference/advanced/mention-extraction.md): configure
  how Dogsled links document text to entities.
- [Relationship extraction](../../docs/reference/advanced/relationship-extraction.md):
  extract, review, and compact relationships from documents.
- [SDK codegen](../../docs/reference/advanced/sdk-codegen.md): generate a typed SDK
  over the entity graph.
- [MCP `read_source`](../../docs/reference/advanced/mcp-read-source.md): serve
  documents and chunks with citations through a Model Context Protocol (MCP) tool.
- [Embeddings and AI providers](../../docs/guides/embeddings-and-ai.md): configure the
  model roles that extraction uses when it doesn't fall back to `compromise`.
