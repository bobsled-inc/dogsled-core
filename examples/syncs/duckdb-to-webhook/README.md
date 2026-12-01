# DuckDB to webhook sync

This example shows the files that `dogsled sync` needs to send rows from a DuckDB
table to a webhook.

## What the example shows

- A sync, `syncs/contacts_to_webhook.yml`, that reads eligible rows from a projection
  table in DuckDB in `observed_at` order.
- An action, `actions/notify_contact.yml`, that sends each row's email address, first
  name, and last name to an HTTPS webhook in a `POST` request.
- A DuckDB integration, `integrations/duckdb.yml`, for the `demo.db` file.

## Before you begin

- Install Node.js 24 or later.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

## Run the example

To try the sync without sending any data, follow these steps in this folder:

1. Create `demo.db` with a `main.contacts_to_webhook_projection` table that holds one
   fictional contact:

   ```bash
   dogsled query "CREATE TABLE main.contacts_to_webhook_projection AS SELECT 'contact-1' AS entity_id, TIMESTAMP '2026-01-02 03:04:05' AS observed_at, 'eligible' AS readiness_status, 'avery@example.com' AS email, 'Avery' AS first_name, 'Example' AS last_name" --db-path demo.db
   ```

   The sync uses `observed_at` and `entity_id` as its cursor, filters on
   `readiness_status`, and passes the name and email columns to the action. Every
   `sync run` command reads this table, including a dry run.

1. List and validate the sync, and then run it without sending data:

   ```bash
   dogsled sync list --json
   dogsled sync validate contacts_to_webhook --json
   dogsled sync run contacts_to_webhook --dry-run --json
   ```

   The list shows the `contacts_to_webhook` sync, and validation reports
   `"valid":true`. The dry run reads the row but doesn't send it. The dry-run output
   is similar to the following:

   ```text
   {"run_id":"2876a54dd22948c194f578d765e098ec","sync_name":"contacts_to_webhook","status":"completed","started_at":"2026-11-30T18:00:20.898Z","dry_run":true,"counters":{"processed":1,"succeeded":0,"failed":0,"skipped":1},"ended_at":"2026-11-30T18:00:20.908Z"}
   ```

1. **Optional:** To send rows, replace the placeholder URL
   `https://example.com/dogsled-sync-webhook` in `actions/notify_contact.yml` with your
   endpoint, and then run the sync without `--dry-run`.

## What's next

- [Send data to other systems](../../../docs/guides/syncs-and-actions.md): write
  syncs and actions for your own data.
