# Snowflake materializations

This example is a model project that builds four Snowflake materializations from one
raw orders table: a view, a table, an incremental table, and a dynamic table. You can
compile every model without a Snowflake account; running them needs one.

## What the example shows

- A staging view, `stg_orders`, over the `RAW.ORDERS` source table.
- A table, `dim_customers_from_orders`, that rolls orders up to one row per customer.
- An incremental table, `fct_orders_incremental`, that merges changed orders by
  `ORDER_ID`.
- A Snowflake dynamic table, `hot_customer_revenue`, with `TARGET_LAG = DOWNSTREAM`.
- Snowflake authentication with a programmatic access token (`auth.type: pat`), with
  every environment variable declared in `auth_env_vars`.

The project contains the following files:

```text
├── model-spec.yml
├── integrations/
│   ├── snowflake.yml                   the Snowflake model warehouse
│   └── duckdb.yml                      an in-memory DuckDB integration
├── sources/
│   └── snowflake/orders.yml            RAW.ORDERS, one row per order update
└── models/
    ├── stg_orders.yml                  view
    ├── dim_customers_from_orders.yml   table
    ├── fct_orders_incremental.yml      incremental, merge on ORDER_ID
    └── hot_customer_revenue.yml        dynamic table
```

## Before you begin

To compile the models, you need only Dogsled. Compiling doesn't connect to Snowflake,
so you can set the environment variables in the following steps to placeholder values.

To run the models, you also need the following:

- A Snowflake database with a `RAW.ORDERS` table that has the columns in
  `sources/snowflake/orders.yml`.
- A warehouse, and a role that can create views, tables, and dynamic tables in the
  `ANALYTICS` schema.
- A programmatic access token for the Snowflake user.
- The Snowflake driver, installed next to Dogsled. For more information, see
  [Install a warehouse driver](../../docs/guides/load-data.md#install-a-warehouse-driver).

## Run the example

To compile and run the models, follow these steps from this folder:

1. Set the connection variables, and enter the access token without echoing it to the
   terminal:

   ```bash
   export SNOWFLAKE_ACCOUNT=ACCOUNT_IDENTIFIER
   export SNOWFLAKE_USER=USER_NAME
   export SNOWFLAKE_ROLE=ROLE_NAME
   export SNOWFLAKE_WAREHOUSE=WAREHOUSE_NAME
   export SNOWFLAKE_DATABASE=DATABASE_NAME
   read -rs SNOWFLAKE_PAT && export SNOWFLAKE_PAT
   ```

   Replace the following:
   - `ACCOUNT_IDENTIFIER`: your Snowflake account identifier.
   - `USER_NAME`: the Snowflake user that the access token belongs to.
   - `ROLE_NAME`: the role that creates the models.
   - `WAREHOUSE_NAME`: the warehouse that runs the queries.
   - `DATABASE_NAME`: the database that contains `RAW.ORDERS`.

1. Validate the models:

   ```bash
   dogsled model validate --integration snowflake
   ```

   The output is similar to the following:

   ```text
   ✓ stg_orders (5 columns)
   ⚠ dim_customers_from_orders (3 warnings)
   ...
   ✓ fct_orders_incremental (5 columns)
   ⚠ hot_customer_revenue (3 warnings)
   ...

   Validated 4 model(s): 2 passed, 2 warnings
   ```

   The warnings are expected. Two models use aggregate expressions that Dogsled passes
   to Snowflake unchanged, as `raw_sql`, instead of translating them.

1. Review the SQL for the dynamic table:

   ```bash
   dogsled model compile hot_customer_revenue --integration snowflake
   ```

   The output is similar to the following:

   ```text
   CREATE OR REPLACE DYNAMIC TABLE "DATABASE_NAME"."ANALYTICS"."HOT_CUSTOMER_REVENUE"
     TARGET_LAG = DOWNSTREAM
     WAREHOUSE = WAREHOUSE_NAME COPY GRANTS
   AS (
   SELECT CUSTOMER_ID AS CUSTOMER_ID, ... FROM "DATABASE_NAME"."ANALYTICS"."FCT_ORDERS_INCREMENTAL" GROUP BY CUSTOMER_ID
   );
   ```

1. Optional: show the plan without running it:

   ```bash
   dogsled model run --integration snowflake --dry-run
   ```

1. Run the models in Snowflake:

   ```bash
   dogsled model run --integration snowflake
   ```

   Dogsled creates the view, the table, the incremental table, and the dynamic table in
   order of their references. On later runs, `fct_orders_incremental` merges only the
   orders that changed.

## What's next

- [Build models](../../docs/guides/build-models.md#materializations): every
  materialization and when to use it.
- [Materializations reference](../../packages/model-spec/docs/materializations-reference.md):
  the fields and generated SQL for each materialization.
- [Snowflake and BigQuery in one project](../multi-connection/README.md): run models in
  two warehouses from one project.
