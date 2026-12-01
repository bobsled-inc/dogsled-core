# Learn sandbox

This workspace is the credential-free dataset for the `dogsled learn` tutorial. It
teaches the extract, load, model, and query workflow with synthetic e-commerce data in
a local DuckDB file.

## Tables

The sandbox has the following seed tables:

| Table        | Rows | Description                                      |
| ------------ | ---- | ------------------------------------------------ |
| `products`   | 25   | Product catalog in five categories               |
| `orders`     | 60   | Customer orders from November 2025 to April 2026 |
| `line_items` | 90   | Order line items that reference products         |

The sandbox needs no credentials. It uses a local DuckDB file, `learn.duckdb`, and all
data is synthetic and stored in `seeds/data/`.

## Run the sandbox

To load the seeds, validate and compile the models, and query the results, run the
following commands from this folder:

```bash
# Load the seed CSV files into DuckDB
dogsled model seed load --runner ./runner.duckdb.js --dialect duckdb

# Query the loaded data
dogsled load query --db-path ./learn.duckdb "SELECT * FROM products LIMIT 5"

# Validate the models and compile one of them
dogsled model validate --integration duckdb
dogsled model compile stg_orders --integration duckdb

# Run all models, which creates views and tables
dogsled model run --integration duckdb

# Query the fact table
dogsled load query --db-path ./learn.duckdb "SELECT * FROM fct_order_summary"
```

## Models

The sandbox defines the following models:

| Model               | Type  | Description                                      |
| ------------------- | ----- | ------------------------------------------------ |
| `stg_orders`        | View  | Staging layer: typed and cleaned orders          |
| `fct_order_summary` | Table | Fact table: revenue per customer with item count |

## Used by

The `dogsled learn` tutorial uses this workspace in Phase 1 and Phase 4. To run those
phases, use the following commands:

```bash
dogsled learn --section "Phase 1"   # Credential-free extract and load
dogsled learn --section "Phase 4"   # Data modeling
```
