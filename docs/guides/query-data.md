# Query data

This guide shows how to query the tables that you loaded, query an API as if it were a
table, and run verified queries by name.

## Before you begin

- Complete [Get started](../getting-started.md) and [Build models](build-models.md).
  The examples continue their `shop` project.
- Make sure that you have network access. The API examples call the public
  [JSONPlaceholder](https://jsonplaceholder.typicode.com) test API.

## Query a database

`dogsled query` runs SQL against a DuckDB file or a BigQuery dataset. To list the
customers by total amount, run the following command:

```bash
dogsled query "SELECT customer, total_amount FROM analytics.customer_revenue ORDER BY total_amount DESC" \
  --db-path .dogsled/dogsled.duckdb
```

The output is similar to the following:

```text
customer	total_amount
linus	300
ada	162.75
grace	95.75
```

In a terminal, the result is tab-separated. When the output goes to a pipe, a file,
or a CI job, it's JSON, and `--yaml` prints YAML instead. To query BigQuery, pass
`--dest bigquery` with `--project-id` and `--dataset-id`, and optionally `--location`
and `--key-filename`. `dogsled load query` is the same command.

## Query an API as a table

`dogsled source-query` runs SQL over `sources.NAME` tables, where each name is an
API-backed source. Dogsled calls the API when the query needs its rows, loads them into
the project's cache destination, and runs the query there.

An API-backed source needs a resource with a `query` block, which lists the filters
that the API accepts and binds them to the resource's inputs. To query the users from
JSONPlaceholder, follow these steps:

1. Replace `resources/jsonplaceholder/users.yml` from Get started with the following
   file:

   ```yaml
   spec_version: '1'
   type: resource
   name: users
   description: Fictional users from the JSONPlaceholder test API.
   integration: jsonplaceholder
   api:
     endpoint: /users
     method: GET
   input:
     id: { type: integer }
   query:
     filters:
       id:
         operators: [eq]
         bind:
           eq: { input: id }
   output:
     id: { type: integer, path: $.id }
     name: { type: string, path: $.name }
     email: { type: string, path: $.email }
     city: { type: string, path: $.address.city }
   extract:
     record_path: $
     table:
       primary_key: [id]
   ```

1. Create `sources/users.yml`. The `connection` field names a warehouse integration in
   the project, here `warehouse`. It doesn't change where Dogsled stores the rows:

   ```yaml
   spec_version: '0.2'
   type: source
   name: users
   source_type: api_resource
   integration: jsonplaceholder
   resource: users
   connection: warehouse
   mode: lazy
   schema:
     columns:
       - { name: id, type: INTEGER }
       - { name: name, type: STRING }
       - { name: email, type: STRING }
       - { name: city, type: STRING }
   ```

1. Query the source:

   ```bash
   dogsled source-query "SELECT city, count(*) AS users FROM sources.users GROUP BY city ORDER BY city LIMIT 3"
   ```

   The output is similar to the following:

   ```text
   source=users target=duckdb table=bronze.users filter_hash=30a0924a3360be687d1df9fcbbfdff62 snapshot_age=0s records=10 action=materialized duration_ms=383 refresh_reason=first_load rate_budget_remaining=3599998 rate_budget_limit=3600000 etag_hit=false total_rows=10 snapshot_kind=canonical snapshot_variant=canonical
   {"city":"Aliyaview","users":1}
   {"city":"Bartholomebury","users":1}
   {"city":"Gwenborough","users":1}
   query_total_ms=452
   ```

The first and last lines go to standard error. The first line is a receipt that
describes what Dogsled did: `records=10 action=materialized` means that it fetched 10
records from the API and stored them in `bronze.users`. The result rows go to standard
output as JSON Lines. When the output goes to a pipe, the command prints one JSON
object that holds the rows and the receipts.

The `mode` field sets how Dogsled caches the rows:

- `live` calls the API on every query and keeps nothing.
- `lazy`, the default, stores the rows and reuses them in later queries, and the
  receipt shows `action=reused`. To fetch older rows again, set `max_age`, such as
  `1h`.
- `extract` never calls the API. It reads the table that a pipeline already loaded
  into the destination, and fails if the table is missing.

`dogsled source-query` stores the rows in the destination that `.dogsled/config.yml`
names: DuckDB, DuckLake, Snowflake, or BigQuery. `dogsled init` writes this file and
sets the `bronze` schema. To build models on API data, load the data into a table, as
[Get started](../getting-started.md) does, and declare the table as a source.

## Run a verified query

A verified query pairs a question with SQL that answers it, and declares typed
parameters. In the SQL, refer to an API-backed source as `{CONNECTION.SOURCE}`, where
`CONNECTION` is the source's `connection` field, such as `{warehouse.users}`. Refer to
a parameter as `{PARAMETER}`. Dogsled checks each parameter value against its type and
escapes it.

To add and run a verified query, follow these steps:

1. Create `vqs/users_in_city.yml`:

   ```yaml
   spec_version: '0.2'
   type: vq
   name: users_in_city
   nlq: Which users live in a given city?
   sql: SELECT id, name FROM {warehouse.users} WHERE city = {city} ORDER BY id
   parameters:
     - name: city
       type: string
   ```

1. Run the query by name:

   ```bash
   dogsled vq users_in_city --param city=Gwenborough
   ```

   The output is similar to the following:

   ```text
   ...
   {"id":"1","name":"Leanne Graham"}
   ```

A missing or invalid parameter stops the query with exit code 2:

```bash
dogsled vq users_in_city || echo "exit code $?"
```

The output is similar to the following:

```text
✗ missing required VQ parameter "city"
exit code 2
```

To pass session context to a query, use `--session NAME=VALUE`. To read verified
queries from one folder only, use `--vqs-dir`. `dogsled vq` runs verified queries over
API-backed sources only. A query that refers to a model or a warehouse table fails
with exit code 2.

## What's next

- [Semantic model](semantic-model.md): describe what your data means with
  descriptions, metrics, relationships, and verified queries.
- [Extract from an API](extract-from-an-api.md): add authentication, pagination, and
  incremental loads to API resources.
- [Run pipelines](run-pipelines.md): load the tables that `extract` mode sources read.
