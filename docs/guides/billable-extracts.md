# Extract from paid APIs

Some library integrations call APIs that charge for each request or each match, such as
email finders and people-data providers. Dogsled doesn't call these resources through a
plain `extract run`. Instead, you write a plan that lists the input rows and sets a
budget, estimate the plan's cost, and then run the plan. This guide shows each step.

The following table lists the paid resources and how each provider bills them:

| Integration      | Resource           | Billing     | Unit            |
| ---------------- | ------------------ | ----------- | --------------- |
| `hunter`         | `email_finder`     | per request | provider credit |
| `datagma`        | `find_people`      | upper bound | provider credit |
| `findymail`      | `email_finder`     | per match   | provider credit |
| `leadmagic`      | `email_finder`     | per match   | provider credit |
| `exa`            | `search`           | upper bound | USD             |
| `peopledatalabs` | `person_enrich`    | per match   | provider credit |
| `apollo`         | `search_companies` | per request | provider credit |

A _per request_ resource charges for every call, and a _per match_ resource charges only
when it finds a result. An _upper bound_ resource has a price that varies, so Dogsled
estimates the most that each call can cost.

## Before you begin

- Install Dogsled. The commands in this guide are written as `dogsled`. If you installed
  Dogsled in a project folder, as [Get started](../getting-started.md) does, run them as
  `npx dogsled`.
- To run a plan, get an API key from the provider, such as a Hunter API key. You don't
  need a key to estimate a plan.

## Write a plan

A plan reads its input rows from a seed file in CSV, JSON Lines, or YAML format.

To write a plan that finds work email addresses for two prospects, follow these steps:

1. Create `seeds/prospects.csv`:

   ```csv
   first_name,last_name,company_domain
   Ada,Lovelace,example.com
   Grace,Hopper,example.org
   ```

1. Create a plan file named `extract-intents.yml` at the project root:

   ```yaml
   spec_version: '1'
   type: extract-intents
   plans:
     enrich_outbound:
       description: Find work emails for outbound prospects
       budget:
         max_estimated_credits: 300
         on_exceed: fail
       seeds:
         prospects:
           format: csv
           path: ./seeds/prospects.csv
       steps:
         - id: hunter_email_finder
           integration: hunter
           resource: email_finder
           seed: prospects
           input:
             first_name: ${{ seed.first_name }}
             last_name: ${{ seed.last_name }}
             domain: ${{ seed.company_domain }}
           limits:
             max_input_rows: 300
   ```

Dogsled recognizes the plan file by its `type: extract-intents` field. Each step calls
one resource for each seed row and maps seed columns to the resource's inputs. An input
can also be a literal value. `limits.max_input_rows` caps the rows that a step uses.

The budget applies to all the steps of a plan together. With `on_exceed: fail`, a plan
over budget doesn't run. With `on_exceed: warn`, Dogsled logs a warning and runs it.

## Estimate the cost

An estimate makes no API calls. To estimate the cost of the `enrich_outbound` plan, run
the following command:

```bash
dogsled extract estimate --plan enrich_outbound --log-format pretty
```

The output is similar to the following:

```text
✔ hunter_email_finder: estimated_requests=2, estimated_credits=2, estimate_confidence=exact, seed_rows_total=2, seed_rows_executed=2
ℹ Estimate for enrich_outbound: 2 credit(s), 2 request(s), confidence=exact
ℹ   hunter_email_finder: 2 credit(s), 2 request(s), confidence=exact
```

`confidence` is `exact` when each call has a fixed price, and `upper_bound` when the
resource bills per match or has a price that varies. To print the estimate as JSON,
pass `--format json`.

## Run the plan

To run the plan, set the provider's API key, and then load the results like any other
extraction:

```bash
export HUNTER_API_KEY=API_KEY
dogsled extract run --plan enrich_outbound \
  | dogsled load run --dest duckdb --db-path enrich.duckdb
```

Replace `API_KEY` with your Hunter API key.

Dogsled refuses to call a paid resource without a plan and exits with code 2. To see the
error, run the following command:

```bash
dogsled extract run --integration hunter email_finder --log-format pretty \
  || echo "exit code $?"
```

The output is similar to the following:

```text
...
✖ Billable resources require an explicit extract plan: hunter/email_finder. Use "dogsled extract estimate --plan <name>" before "dogsled extract run --plan <name>".
...
exit code 2
```

`dogsled extract scaffold-test` also refuses to test paid resources unless you pass
`--allow-billable-test`.

## What's next

- [Use library integrations](use-library-integrations.md): find, run, and customize the
  other ready-made integrations.
- [Load data](load-data.md): load the results into PostgreSQL, Snowflake, BigQuery, or
  another destination.
- [Connectors](../reference/connectors.md): see every integration, source type, and
  destination.
