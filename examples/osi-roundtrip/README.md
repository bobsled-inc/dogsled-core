# Ossie round trip

This example exports fictional semantic models to Apache Ossie (incubating) documents,
imports them again, and checks that nothing is lost. It needs no account and opens no
database connection.

## What the example shows

- An export of three SQL models, two metrics, and one verified query to Ossie version
  `0.1.1`. Settings that only Dogsled uses travel in a `COMMON` custom extension under
  the default key `BOBSLED`.
- An import into a new folder that compiles to the same SQL as the original models.
  Imported model columns keep their semantics, and the verified query comes back
  unchanged.

## Before you begin

- Install Node.js 24 or later.
- Install Dogsled so that the `dogsled` command is on your `PATH`.
- Copy this example folder to a new location. Use a fresh copy: the round trip creates a
  `converted/` folder that must not exist yet.

## Run the example

In a source checkout that you set up with `pnpm run setup`, `pnpm e2e:osi-roundtrip`
runs the round trip automatically.

### Round-trip the semantic models

To export the models and import them into a new folder, follow these steps:

1. Validate the models, export them to one Ossie document, and import that document
   into a new `converted/` folder:

   ```bash
   dogsled model validate --integration local_duckdb
   dogsled model ossie export --all --name shop --out shop.ossie.yml
   dogsled model ossie import shop.ossie.yml --out converted
   ```

   The output paths must not exist yet. The `converted/` folder contains `sources/`,
   `models/`, `metrics/`, and `verified_queries/` folders. The exported file uses
   `COMMON` extensions with the key `BOBSLED` to carry Dogsled build settings.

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
