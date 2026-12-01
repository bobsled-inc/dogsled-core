# Retail guided tutorial

In this tutorial, a coding agent guides you through a data project for a fictional
home-goods retailer that answers "Which products need attention?" You build a pipeline
and semantic models, query product performance, join reviews from a separate API, and
can classify support conversations with AI. All of the data is synthetic.

## Before you begin

- Install Dogsled in a project folder, as described in
  [Install Dogsled](../getting-started.md#install-dogsled).
- Install the Dogsled Core plugin in Claude Code or Codex. For more information, see
  [Dogsled Core plugin](../../plugins/dogsled-core/README.md).
- Install OpenSSL. The tutorial uses it to create a certificate for a local HTTPS API.
- Optional: For the AI chapter, have an account with a supported AI provider.

## Start the tutorial

In Claude Code or Codex, open your project folder and ask your agent to
**start the retail tutorial**. That request uses the `dogsled-retail` skill. The
`dogsled-tutorials` skill also offers Retail, together with [TV Night](tv-night.md),
when you ask to learn Dogsled with a tutorial. If the folder already has a Retail
project, your agent resumes it from its saved progress.

During setup, your agent runs commands like the following:

```bash
npx dogsled examples init retail --dir retail-project
cd retail-project
npx dogsled onboarding guide --tutorial retail
npx dogsled onboarding render
```

Follow your agent one chapter at a time. The starter project has source files but no
database or models. Chapters 1 to 5 use only local files and a local HTTPS API, so they
need no external service. For the setup, the local certificate, and every chapter's
commands, see the
[Retail README](../../packages/dogsled/examples/retail/README.md).

## What you build

The tutorial has six chapters:

1. Connect sources.
1. Build an ETL pipeline.
1. Build semantic models.
1. Query product performance.
1. Query across sources.
1. Build an agentic transformation.

Retail uses the same local tutorial page, saved checks, and inspection reviews as TV
Night. The scenario asks which products need attention, and the models keep the
business meaning: they exclude cancelled orders, subtract refunds, count the distinct
days on which a product was in stock, join on `product_id`, and leave a support case's
product empty when its identity is ambiguous. The findings are analysis; the tutorial
takes no action on customers or inventory.

## Inspect the ontology

Chapter 3 also introduces customer ontologies. Follow `SalesLine → Product → Supplier`
in the [ontology](../../packages/dogsled/examples/retail/context/retail.ontology.yml),
and inspect its
[data mapping](../../packages/dogsled/examples/retail/context/retail.mapping.yml). The
ontology explains why a sales line isn't a unit sold; the semantic models supply the
quantities, filters, and calculations. Before you build the models, inspect and
validate the ontology:

```bash
npx dogsled ontology describe retail --concept SalesLine --yaml
npx dogsled ontology validate --strict
```

## The optional AI chapter

Chapter 6 calls your AI provider. It uses the same consent controls as TV Night: you
choose the provider and model, the batch is bounded, you inspect one pilot result first,
cost settings are explicit, and your agent doesn't retry without your approval. The
pilot runs `npx dogsled onboarding verify transform --ticket-id case-0001`, which checks
one result and leaves the chapter's progress unchanged. Offline fixtures never count as
a completed AI chapter, and if you skip AI, that chapter stays incomplete.

## What's next

- [TV Night](tv-night.md): a guided tutorial with public TV data.
- [Customer ontologies](customer-ontologies.md): describe business concepts and map them
  to your models.
- [Query data](query-data.md): query models and API-backed sources.
