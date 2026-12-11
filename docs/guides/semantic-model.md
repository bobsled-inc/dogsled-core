# Semantic model

A project's semantic model records what its data means, so that people and agents can
answer questions with the right tables and definitions. This guide shows how to add
descriptions, AI context, synonyms, metrics, relationships, and verified queries, and
how to validate the result and exchange it with other tools.

The semantic model isn't a separate file. It lives in the model files and in the
`metrics/`, `relationships/`, and `vqs/` folders next to them. Dogsled validates it with
your models, exports it for other tools, and runs verified queries. Entities are the
other part of the semantic model. For more information, see
[Entity graph](entity-graph.md).

## Before you begin

Complete [Build models](build-models.md). The examples continue its `shop` project,
which has the `customer_revenue`, `top_customers`, and `daily_revenue` models.

## Descriptions and AI context

Sources, models, columns, metrics, and relationships each take a `description` for
people and an `ai_context` for agents. `ai_context` is either text or a mapping with
keys that you choose, such as `instructions` and `synonyms`. Dogsled checks that it's
text or a mapping, keeps it in exports, and leaves its meaning to the agent that reads
it.

To add AI context to the `customer_revenue` model, run the following command:

```bash
cat >> models/customer_revenue.yml <<'EOF'
ai_context:
  instructions: Use this model for questions about customer spend. Amounts are in US dollars.
  synonyms: [spend, revenue per customer]
EOF
```

## Synonyms

Synonyms are other names that people use for a source, model, column, or metric.
Write them in a `synonyms` list. For example, the following source column has two
synonyms:

```yaml
schema:
  columns:
    - name: parcel_number
      type: VARCHAR
      synonyms: [APN, parcel id]
```

Dogsled also reads synonyms from `ai_context.synonyms`, where Apache Ossie
(incubating) keeps them. Dogsled merges the two lists: `synonyms` first, then
`ai_context.synonyms`, without entries that repeat an earlier one apart from case or
spacing. Ossie export writes the merged list to `ai_context.synonyms`. Ossie import
moves it back to `synonyms`, so a second export writes the same document.

Dogsled ignores a key that it doesn't use in a SQL model file or in a column of a
source file, such as a misspelled `synonym`. `dogsled model compile`,
`dogsled model run`, and `dogsled model test` print a warning for each ignored key, but
`dogsled model validate` doesn't. Two cases are different: an agentic model file with
an unknown key fails validation, and Dogsled doesn't load a source file with an unknown
key at the top level, so models that read that source fail with an unknown source
reference.

## Metrics

A metric is a named aggregate over one model. To add a metric for total revenue,
create `metrics/total_revenue.yml`:

```yaml
spec_version: '0.2'
type: metric
name: total_revenue
description: Total order amount across customers.
ai_context: Revenue before refunds. Prefer this metric over summing orders yourself.
model: customer_revenue
expression: SUM(total_amount)
```

## Relationships

A relationship says how two models join. To declare how `top_customers` joins
`customer_revenue`, create `relationships/top_to_revenue.yml`:

```yaml
spec_version: '0.2'
type: relationship
name: top_to_revenue
left_model: top_customers
right_model: customer_revenue
join_columns:
  - left: customer
    right: customer
relationship_type: many_to_one
```

## Validate the semantic model

To check that each metric and relationship points at models and columns that exist,
run `dogsled model validate`:

```bash
dogsled model validate --integration warehouse
```

The output is similar to the following:

```text
✓ metadata: 1 metric(s), 1 relationship(s), 0 entity relationship(s), 0 VQ(s)
...
Validated 3 model(s): 3 passed
```

To give other tools the metadata as JSON, run
`dogsled model compile --output build --include-metadata`. The command writes
`metrics.json`, `relationships.json`, `entity-relationships.json`, and `vqs.json` to
the `build` folder. Dogsled Core doesn't compute metrics itself.

## Verified queries

A verified query (`type: vq`) pairs a question with SQL that answers it, and declares
typed parameters. Agents use verified queries as worked examples, and
`dogsled vq NAME` runs one by name. For more information, see
[Run a verified query](query-data.md#run-a-verified-query).

## Exchange models with Apache Ossie

[Apache Ossie](https://ossie.apache.org/) is a vendor-neutral format for exchanging
semantic models. Dogsled exports sources, models, metrics, and relationships to one
Ossie `0.1.1` YAML document, and imports Ossie documents into Dogsled files. The export
carries verified queries in a `COMMON` extension.

To export the `shop` project and import the result into a new folder, run the following
commands in the project folder:

```bash
dogsled model ossie export --all --name shop \
  --out ../shop.ossie.yaml --human
dogsled model ossie import ../shop.ossie.yaml --project . --out ../imported --human
grep "ai_context: Revenue" ../shop.ossie.yaml
```

The output is similar to the following:

```text
Ready: 1 generated file(s)
...
Ready: 6 generated file(s)
...
    ai_context: Revenue before refunds. Prefer this metric over summing orders yourself.
```

Keep exported documents and imported files outside the project folder until you review
them. `dogsled model validate` reads every file in the project, so an exported Ossie
document or a second copy of a model in the project makes validation fail.

Export uses Ossie `0.1.1`, the released standard. The export lists what it drops from
the native model. Import never overwrites files: `--out` must name a new directory, and
without `--out` the command only previews the files. To fail instead of dropping
information, pass `--strict`. To attach imported datasets to your integrations, pass
`--connection`, `--bind`, or `--map-connection`.

The export carries the project's verified queries in a `COMMON` extension using the
default key `BOBSLED`, and import writes them back as `type: vq` files in a
`verified_queries/` folder. The export includes a query only when it also exports every
model and source that the query refers to. A query that refers to none of them goes in
only with `--all`. To use a different extension key, pass `--extension-key`. A document
exported with a key other than `BOBSLED` imports without build settings or verified
queries unless you pass the matching `--extension-key`. For the full rules, see
[Verified queries](../../packages/model-spec/docs/ossie-interchange.md#verified-queries)
and
[Extension key](../../packages/model-spec/docs/ossie-interchange.md#extension-key)
in the Ossie interchange reference.

## What's next

- [Query data](query-data.md): run verified queries over API-backed sources.
- [Customer ontologies](customer-ontologies.md): describe business concepts and map
  them to your models.
- [Project guide and skills](project-skills.md): give coding agents a guide to your
  data and skills for specific tasks.
- [Entity graph](entity-graph.md): resolve records from several sources into one
  entity each.
