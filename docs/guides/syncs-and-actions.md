# Send data to other systems

Dogsled can also write to other systems. An _action_ is one call to another system, such
as a webhook or an API request. A _sync_ runs an action for each new row of a warehouse
table and remembers where it stopped. This guide shows how to define and call an action,
run a sync, and send entity graph records to an action.

## Before you begin

Install Dogsled, as described in [Get started](../getting-started.md#install-dogsled).
The examples run in a Dogsled project folder and use a local DuckDB file.

## Actions

An action file declares the request and its typed inputs. To define an action that
posts a contact to a webhook, create `actions/notify_contact.yml`:

```yaml
spec_version: '1'
type: action
transport: webhook
integration: webhook
name: notify_contact
tags: [example, contacts]
description: Send a contact row to an HTTPS webhook endpoint.
webhook:
  url: https://hooks.example.com/contacts
  method: POST
  request_body:
    email: ${{ input.email }}
    first_name: ${{ input.first_name }}
    last_name: ${{ input.last_name }}
input:
  email:
    type: string
    required: true
  first_name:
    type: string
  last_name:
    type: string
    required: true
```

The URL `https://hooks.example.com/contacts` is a placeholder. Before you run a sync
without `--dry-run`, replace it with an endpoint that you control.

Dogsled names an action after its integration and its name, here
`webhook/notify_contact`. The library integrations also include actions, such as
`hubspot/create_note`. To list the actions that have a tag and preview a call, run the
following commands:

```bash
dogsled act --list --tag example
dogsled act webhook/notify_contact --input email=ada@example.com --input last_name=Lovelace --dry-run
```

The output is similar to the following:

```text
Name                    Transport  Integration  Tags               Required Inputs
webhook/notify_contact  webhook    webhook      example, contacts  email, last_name
{
  "status": "skipped",
  "action": "webhook/notify_contact",
  ...
  "preview": {
    "action": "webhook/notify_contact",
    "operation": "POST",
    "target_host": "hooks.example.com",
    ...
```

`--dry-run` builds and checks the request, and prints a preview without sending it.
Without `--dry-run`, Dogsled sends the request, and a successful call returns
`"status": "success"`. `--describe` prints an action's inputs, and `--input-json` passes
all inputs as one JSON object.

## Syncs

A sync reads new rows from a table or view, called a _projection_, in cursor order. It
maps each row to an action's inputs and calls the action. The sync keeps a checkpoint, a
receipt for each row, and the failed rows in a folder named after the sync under
`.dogsled/sync-state/`.

To send the eligible contacts in a DuckDB table to the webhook action, follow these
steps:

1. Create `integrations/duckdb.yml`, which points to a DuckDB file named `demo.db`:

   ```yaml
   spec_version: '1'
   type: integration
   name: duckdb
   source_type: duckdb
   connection:
     schema: main
   auth:
     type: file
     path: demo.db
   ```

1. Create a projection table with three contacts, two of which are eligible:

   ```bash
   dogsled query "CREATE TABLE main.contacts_to_webhook_projection AS SELECT * FROM (VALUES ('e1','ada@example.com','Ada','Lovelace','eligible', TIMESTAMP '2026-01-01 10:00:00'), ('e2','grace@example.com','Grace','Hopper','eligible', TIMESTAMP '2026-01-02 10:00:00'), ('e3','linus@example.com','Linus','T','blocked', TIMESTAMP '2026-01-03 10:00:00')) t(entity_id, email, first_name, last_name, readiness_status, observed_at)" \
     --db-path demo.db
   ```

1. Create `syncs/contacts_to_webhook.yml`:

   ```yaml
   spec_version: '1'
   type: sync
   name: contacts_to_webhook
   description: Push eligible contact projection rows to a webhook action.
   source:
     type: projection
     connection: duckdb
     projection_ref: main.contacts_to_webhook_projection
     cursor:
       field: observed_at
       tie_breaker_fields: [entity_id]
       initial_value: '1970-01-01T00:00:00.000Z'
     filters:
       readiness_status: eligible
   target:
     action: webhook/notify_contact
     entity_key:
       fields: [email]
     input_mapping:
       email: email
       first_name: first_name
       last_name: last_name
   options:
     state_backend: local
     page_size: 500
     on_record_error: skip
   ```

1. Validate the sync and run it:

   ```bash
   dogsled sync validate contacts_to_webhook
   dogsled sync run contacts_to_webhook
   ```

   The output is similar to the following:

   ```text
   valid: true
   ...
   status: completed
   dry_run: false
   counters:
     processed: 2
     succeeded: 2
     failed: 0
     skipped: 0
   ...
   ```

   Two contacts are eligible, so the webhook receives two requests.

1. Run the sync again, and read its checkpoint:

   ```bash
   dogsled sync run contacts_to_webhook
   cat .dogsled/sync-state/contacts_to_webhook/checkpoint.json
   ```

   The output is similar to the following:

   ```text
   ...
   counters:
     processed: 0
   ...
   {
     "cursor_value": "2026-01-02 10:00:00",
   ...
   ```

   The second run sends nothing, because the checkpoint is past both eligible rows.

The following rules apply to every sync:

- `--dry-run` builds every request without sending it, writing receipts, or moving the
  checkpoint. `--limit` caps the number of rows that a run processes.
- Dogsled calls the action at least once for each row. If a run stops after a call but
  before it saves the checkpoint, the next run repeats the calls since the last saved
  checkpoint. `entity_key` identifies the record in the receipts.
- With `on_record_error: skip`, Dogsled records a failed row and continues. After
  `consecutive_failure_threshold` failures in a row, 10 by default, the run stops. With
  `on_record_error: fail`, the run stops at the first failed row.
- Syncs read from DuckDB, PostgreSQL, BigQuery, Snowflake, and Databricks.
- A sync's `schedule` field is information for your scheduler. Dogsled Core runs a sync
  only when you run `dogsled sync run`.

## Entity activation

`dogsled activate` (also `dogsled entity-graph activate`) sends entity graph records to
an action and records each dispatch in the entity graph audit log. `activate receipts`
queries those records. `dogsled extract activate` calls an API action for every `RECORD`
message that it reads on standard input.

## What's next

- [Entity graph](entity-graph.md): build the entity records that activation sends.
- [Project files](../reference/project-files.md#actions-and-syncs): every field of action
  and sync files.
- [Use library integrations](use-library-integrations.md): the integrations whose
  actions you can call.
