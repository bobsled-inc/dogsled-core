# Ossie round trip

This example exports fictional semantic models and a customer ontology to Apache Ossie
(incubating) documents, imports them again, and checks that nothing is lost. It needs
no account and opens no database connection.

## What the example shows

- An export of three SQL models, two metrics, and one verified query to Ossie version
  `0.2.0.dev0`. Settings that only Dogsled uses travel in a `DOGSLED` custom
  extension.
- An import into a new folder that compiles to the same SQL as the original models.
  Imported model columns keep their semantics, and the verified query comes back
  unchanged.
- A customer ontology and its mapping, which explain what an order is separately from
  the models that aggregate orders.
- An ontology export and import, and the version check that rejects ontology exports
  to Ossie `0.1.1`.

## Before you begin

- Install Node.js 24 or later.
- Install Dogsled so that the `dogsled` command is on your `PATH`.
- Copy this example folder to a new location. Use a fresh copy: the round trip in the
  second part creates a `converted/` folder that the ontology commands in the first
  part can't run with.

## Run the example

In a source checkout that you set up with `pnpm run setup`, `pnpm e2e:osi-roundtrip`
runs both parts automatically. It also imports the exported ontology into a separate
temporary project and checks the concepts, mappings, and source references again.

### Explore the customer ontology

The `context/shop.ontology.yml` file says that an `Order` is an individual purchase
with an identifier, an amount, and a status. The `order_summary` model groups orders
by status, so its rows aren't individual orders. This distinction matters when a
coding agent chooses which dataset to count.

The `context/shop.mapping.yml` file connects `Order` to `orders.id`, and the order's
amount and status to `orders.amount` and `orders.status`. These fields come from the
existing `local_duckdb.orders` source. The ontology explains the concepts; the
semantic models and metrics define the transformations and calculations.

To read, validate, export, and import the ontology, run the following commands in the
fresh copy:

```bash
dogsled ontology describe shop --concept Order --yaml
dogsled ontology validate --strict --json
dogsled ontology export --ossie-version 0.2.0.dev0 --out ../shop-ontology-export
dogsled ontology import ../shop-ontology-export/*.yml --json
```

The export folder must not exist yet. The export writes three files: the ontology,
its mapping, and the semantic model that the mapping refers to. The import returns
previews of native files and doesn't write them. To apply the imported files, use a
separate project, so that they don't duplicate the original definitions. An export
with `--ossie-version 0.1.1` fails, because that version has no ontologies.

### Round-trip the semantic models

To export the models and import them into a new folder, follow these steps:

1. Validate the models, export them to one Ossie document, and import that document
   into a new `converted/` folder:

   ```bash
   dogsled model validate --integration local_duckdb
   dogsled model ossie export --all --name shop --ossie-version 0.2.0.dev0 --out shop.ossie.yml
   dogsled model ossie import shop.ossie.yml --out converted
   ```

   The output paths must not exist yet. The `converted/` folder contains `sources/`,
   `models/`, `metrics/`, and `verified_queries/` folders.

1. Copy the integrations into the converted project, and then validate it:

   ```bash
   cp -R integrations converted/
   cd converted
   dogsled model validate --integration local_duckdb
   ```

   Ossie documents don't carry connection details, so the converted project needs
   the original `integrations/` folder.

## Limitations

When every imported field maps to a native Dogsled file, the imported files don't
record that they came from an Ossie document.

## What's next

- [Semantic model](../../docs/guides/semantic-model.md): exchange models with Apache
  Ossie and describe metrics and verified queries.
- [Customer ontologies](../../docs/guides/customer-ontologies.md): write an ontology
  and mapping for your own data.
