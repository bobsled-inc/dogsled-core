# Secret redaction

This example loads one fictional event with a token from an environment variable, and
its automated check confirms that resolved secrets never appear in output, errors, or
saved files.

## What the example shows

- An integration that stores references to environment variables, never the
  resolved token.
- A load that authenticates with that token.
- An automated check that searches every output and saved file for the secret values.

## Before you begin

- Clone the Dogsled Core repository. The test API script, `scripts/e2e/mock-api.mjs`,
  is in the repository.
- Install Node.js 24 or later and OpenSSL.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

## Run the example

To load the event yourself, follow these steps:

1. From the repository root, start the fictional HTTPS API in one terminal:

   ```bash
   node scripts/e2e/mock-api.mjs secret-redaction
   ```

   The script prints five `export` commands. They set a loopback URL, a synthetic
   local token, the path to a temporary certificate, and
   `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, which lets the extractor connect to a
   loopback address. Keep the API running until you finish the example.

1. Open a second terminal at the repository root and run the five `export` commands.
   Then copy the example project and change to its folder:

   ```bash
   cp -R examples/secret-redaction /tmp/dogsled-secret-redaction
   cd /tmp/dogsled-secret-redaction
   ```

1. Load the event, and then query it:

   ```bash
   dogsled pipeline --integration shop_api --resource events --dest duckdb --db-path data.duckdb --verbose --log-format json
   dogsled query 'SELECT * FROM events' --db-path data.duckdb
   ```

   The query returns one row. The `integrations/shop_api.yml` file still contains
   only the environment variable reference, not the token.

1. To stop the API, press Control+C in its terminal.

## Run the automated check

To run the full check, set up the checkout with `pnpm run setup`, and then run the
following command from the repository root:

```bash
pnpm e2e:secret-redaction
```

The check replaces the API token and a PostgreSQL password with random synthetic
values. It runs one load that succeeds and one load to PostgreSQL that fails. Then it
searches standard output, standard error, the state, the configuration, and every
saved file, including DuckDB and WAL files, for both values. The check fails if
either value appears. It uses no real credentials.

## What's next

- [Extract from an API](../../docs/guides/extract-from-an-api.md): declare the
  environment variables that hold your credentials with `auth_env_vars`.
- [Environment variables](../../docs/reference/environment-variables.md): see the
  variables that change Dogsled's behavior, such as
  `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`.
- [Network audit](../network-audit/): check which network addresses the CLI
  contacts.
