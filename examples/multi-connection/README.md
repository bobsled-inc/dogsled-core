# Snowflake and BigQuery in one project

This example is a model project with two warehouse integrations, Snowflake and
BigQuery. It compiles and runs models in both warehouses from one `model-spec.yml`
file, and you can scope any command to one warehouse.

## What the example shows

- Compiling and running models for two integrations from one project.
- The `--integration` option, which limits a command to one warehouse.
- A `target_schema` override on individual models in both warehouses.
- A `target_database` override on a Snowflake model. BigQuery models in this example
  don't override the project.
- Snowflake authentication with an RSA key, in `integrations/snowflake.yml`.
- BigQuery authentication with Application Default Credentials (ADC), in
  `integrations/bigquery.yml`.
- Secrets loaded from a file with `--secrets secrets.yml`.
- Four metrics, four relationships, and three verified queries across both
  warehouses, which `--include-metadata` writes as JSON.

The project contains the following files:

```text
├── model-spec.yml
├── secrets.example.yml        → copy to secrets.yml, fill in
├── integrations/
│   ├── snowflake.yml          rsa_key auth
│   └── bigquery.yml           adc auth
├── sources/
│   ├── snowflake/{customers,orders,lineitems}.yml
│   └── bigquery/{customers,orders,lineitems}.yml
├── models/
│   ├── sf_stg_customers.yml
│   ├── sf_stg_orders.yml
│   ├── sf_stg_lineitems.yml
│   ├── sf_fct_orders.yml               target_schema: ANALYTICS
│   ├── sf_mart_customer_revenue.yml    target_database + target_schema override
│   ├── bq_stg_customers.yml
│   ├── bq_stg_orders.yml
│   ├── bq_stg_lineitems.yml
│   ├── bq_fct_orders.yml               target_schema: dogsled_multi_conn_analytics
│   └── bq_mart_customer_revenue.yml    target_schema: dogsled_multi_conn_mart
├── metrics/                            # 4 metrics — sf + bq revenue, order count, AOV
├── relationships/                      # 4 relationships — fct↔customers, fct↔lineitems × 2
└── vqs/                                # 3 verified queries pinned via `connection: <handle>`
```

Model references use bare names, so every model name must be unique across both
warehouses. The `sf_` and `bq_` prefixes keep the two staging models for customers
apart. Metrics, relationships, and verified queries refer to models by the same bare
names. Each verified query names its warehouse with a `connection` field.

## Before you begin

The example needs the following warehouse resources.

In your Snowflake account, such as `MYORG-MYACCOUNT`:

- A warehouse named `DOGSLED_MULTI_CONN_WH`. An extra-small warehouse with a
  60-second auto-suspend is enough.
- A role named `DOGSLED_MULTI_CONN_ROLE`.
- A database named `DOGSLED_MULTI_CONN_DB` with the schemas `RAW`, `STAGING`, and
  `ANALYTICS`, and seed tables in `DOGSLED_MULTI_CONN_DB.RAW.{CUSTOMERS, ORDERS, LINEITEMS}`.
- A database named `DOGSLED_MULTI_CONN_DB_OVERRIDE` with the schema `MART`.
- A user, such as `"analytics@example.com"`. The `@` character requires double
  quotation marks in DDL.
- An RSA key for that user, such as `/Users/you/.ssh/snowflake/dogsled_multi_conn.p8`.

In BigQuery:

- A project, such as `my-gcp-project`, in the `US` location.
- The datasets `dogsled_multi_conn_raw`, `dogsled_multi_conn_staging`,
  `dogsled_multi_conn_analytics`, and `dogsled_multi_conn_mart`.
- Application Default Credentials. To set them up, run
  `gcloud auth application-default login` and
  `gcloud auth application-default set-quota-project my-gcp-project`.

Install the Snowflake and BigQuery drivers in the project. For more information, see
[Install a warehouse driver](../../docs/guides/load-data.md#install-a-warehouse-driver).

## Run the example

The validate and compile steps don't connect to a warehouse. To run the example,
run the following commands:

```bash
# 1. Copy + fill in secrets.
cp secrets.example.yml secrets.yml
$EDITOR secrets.yml

# 2. Validate both integrations' specs (no warehouse hits).
dogsled model validate

# 3. Compile both dialects to local SQL.
dogsled model compile -o target/
# → target/snowflake/*.sql + target/bigquery/*.sql

# 3b. Also emit metrics/relationships/vqs JSON alongside the SQL tree.
dogsled model compile -o target/ --include-metadata
# → target/metrics.json + target/relationships.json + target/vqs.json

# 4. Dry-run the full plan against both warehouses.
dogsled model run --dry-run --secrets secrets.yml

# 5. Run against one warehouse at a time.
dogsled model run --integration snowflake --secrets secrets.yml
dogsled model run --integration bigquery  --secrets secrets.yml

# 6. Fan out over both warehouses in one shot.
dogsled model run --secrets secrets.yml

# 7. Full refresh — recreates every view from source (no-op for `type: view`
#    on Snowflake/BigQuery since views always `CREATE OR REPLACE`, but keeps
#    run-state fresh).
dogsled model run --full-refresh --secrets secrets.yml
```

The compile step with `--include-metadata` also writes
`target/entity-relationships.json`.

## Where the views land

All 10 models use `materialization: view`, so a run is idempotent: it always runs
`CREATE OR REPLACE` for each view against the current source data. After a run, the
views are in the following locations:

| Warehouse | Model                      | Location                                                          |
| --------- | -------------------------- | ----------------------------------------------------------------- |
| Snowflake | `sf_stg_customers`         | `DOGSLED_MULTI_CONN_DB.STAGING.SF_STG_CUSTOMERS`                  |
| Snowflake | `sf_stg_orders`            | `DOGSLED_MULTI_CONN_DB.STAGING.SF_STG_ORDERS`                     |
| Snowflake | `sf_stg_lineitems`         | `DOGSLED_MULTI_CONN_DB.STAGING.SF_STG_LINEITEMS`                  |
| Snowflake | `sf_fct_orders`            | `DOGSLED_MULTI_CONN_DB.ANALYTICS.SF_FCT_ORDERS`                   |
| Snowflake | `sf_mart_customer_revenue` | `DOGSLED_MULTI_CONN_DB_OVERRIDE.MART.SF_MART_CUSTOMER_REVENUE`    |
| BigQuery  | `bq_stg_*`                 | `my-gcp-project.dogsled_multi_conn_staging.*`                     |
| BigQuery  | `bq_fct_orders`            | `my-gcp-project.dogsled_multi_conn_analytics.bq_fct_orders`       |
| BigQuery  | `bq_mart_customer_revenue` | `my-gcp-project.dogsled_multi_conn_mart.bq_mart_customer_revenue` |

## What's next

- [Build models](../../docs/guides/build-models.md): connect models to a warehouse.
- [Semantic model](../../docs/guides/semantic-model.md): describe metrics,
  relationships, and verified queries.
