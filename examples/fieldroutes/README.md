# FieldRoutes starter models

This example is a starting point for models on the data that the `fieldroutes`
library integration extracts.

## What the example shows

- Staging views, `models/stg_fieldroutes_*`, for customers, offices, employees,
  routes, subscriptions, appointments, tickets, payments, and time clocks.
- Fact views, `models/fct_fieldroutes_*`, for appointments, tickets, and payments.

## Before you begin

This folder contains only models. To use them, load FieldRoutes data into a warehouse
with the `fieldroutes` library integration, and then add the files that the models
expect:

- The staging models read sources through the `fieldroutes` connection handle, such
  as `fieldroutes.customers` and `fieldroutes.time_clocks`.
- The `model-spec.yml` file expects `integrations/` and `sources/` folders, which this
  folder doesn't include. Add an integration for your warehouse and a source file for
  each table that the staging models read.

## What's next

- [Use library integrations](../../docs/guides/use-library-integrations.md): extract
  FieldRoutes data with the `fieldroutes` integration.
- [Build models](../../docs/guides/build-models.md): define sources and connect models
  to a warehouse.
