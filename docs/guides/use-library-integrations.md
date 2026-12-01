# Use library integrations

Dogsled includes 83 ready-made integrations for common APIs. Each one is an integration
file and a set of resources that map the API's responses to typed columns, and each
lists the environment variables that it needs. This guide shows how to find an
integration, run it, test it, and copy it into your project to change it. It also shows
how to generate an integration from an OpenAPI document. For the full list of
integrations, see [Connectors](../reference/connectors.md#library-integrations).

## Before you begin

- Install Dogsled. The commands in this guide are written as `dogsled`. If you installed
  Dogsled in a project folder, as [Get started](../getting-started.md) does, run them as
  `npx dogsled`.
- To run the GitHub examples, create a GitHub personal access token.

## Find an integration

To list the integrations in a category, run the following command:

```bash
dogsled integrations list --category finance
```

The output is similar to the following:

```text
brex         api   finance   6 resources
chargebee    api   finance   10 resources
quickbooks   api   finance   8 resources
recurly      api   finance   5 resources
stripe       api   finance   25 resources
xero         api   finance   6 resources
zuora        api   finance   6 resources
```

To filter by kind, pass `--type` with `api`, `mcp`, or `db`. To print the full records
as JSON, pass `--json`.

To show an integration's resources and the credentials that it needs, run the following
command:

```bash
dogsled integrations show github
```

The output is similar to the following:

```text
GitHub
──────
Category: developer-tools
...
Resources:
...
issues               Issues for a GitHub repository including bug reports, feature requests, and tasks with full metadata
...
Auth setup:
GITHUB_TOKEN — Personal access token or GitHub App token
```

To show one resource, with its endpoint and columns, add the resource name:

```bash
dogsled integrations show github issues
```

The output is similar to the following:

```text
Resource: issues
Integration: github
...
Endpoint: GET /repos/${{ input.owner }}/${{ input.repo }}/issues
```

## Run an integration

Library integrations are built into the CLI, so you can run them without copying any
files. Set the credential that the integration asks for, and pass the resource's inputs
with `--input`. In the GitHub integration, `issues` runs for each repository that `repos`
returns, so you select both resources.

To extract the repositories and issues of an organization, load them into DuckDB, and
count the issues in each repository, run the following commands:

```bash
export GITHUB_TOKEN=ACCESS_TOKEN
dogsled extract run --integration github repos issues --input org=octo-org --quiet \
  | dogsled load run --dest duckdb --db-path github.duckdb
dogsled query "SELECT repository_full_name, count(*) AS issues FROM issues GROUP BY 1 ORDER BY 1" \
  --db-path github.duckdb
```

Replace `ACCESS_TOKEN` with your GitHub personal access token.

The output is similar to the following:

```text
[loader] repos: loaded 4 rows
[loader] issues: loaded 13 rows
repository_full_name	issues
octo-org/hello-world-javascript-action	2
octo-org/octo-repo-go	4
...
```

`octo-org` is a public demo organization on GitHub, so its numbers can change.

## Test an integration without credentials

To test an integration without credentials, run `dogsled extract verify` with `--mock`.
The command replays the integration's recorded responses through the extractor. For
example, to test the Zendesk integration, run the following command:

```bash
dogsled extract verify zendesk --mock
```

The output is similar to the following:

```text
Verification Results

  PASS  zendesk  (8 resources, 8 mock resources, 8 mock fixtures, 0 errors, 0 warnings, no-openapi)

  1 integration(s), 0 error(s), 0 warning(s)
```

## Customize an integration

To copy an integration and the resources that you choose into your project, run
`dogsled integrations init`:

```bash
dogsled integrations init github --resources repos,issues
```

The output is similar to the following:

```text
Created integrations/github.yml
Created resources/github/repos.yml
Created resources/github/issues.yml
...
Required environment variables:
GITHUB_TOKEN — Personal access token or GitHub App token
```

A file in your project takes the place of the built-in file with the same name, so you
can edit the copied resources: drop columns, change defaults, or add incremental
settings. Resources that you didn't copy still come from the library.

Dogsled reserves the names of some common credentials, such as `GITHUB_TOKEN` and
`SLACK_BOT_TOKEN`, so that an API integration in your project can't send them to another
host. A built-in integration can read the reserved names that it declares. A copy in
your project can't read them in its `${{ env.NAME }}` references, even when its
`auth_env_vars` lists them. The copied GitHub integration reads `GITHUB_TOKEN`, so give
the variable a new name before you run it.

To rename the variable and check the result, follow these steps:

1. In `integrations/github.yml`, change `${{ env.GITHUB_TOKEN }}` to
   `${{ env.GITHUB_EXTRACT_TOKEN }}`, and change `GITHUB_TOKEN` to `GITHUB_EXTRACT_TOKEN`
   in `auth_env_vars`.

1. Set the new variable:

   ```bash
   export GITHUB_EXTRACT_TOKEN=ACCESS_TOKEN
   ```

   Replace `ACCESS_TOKEN` with your GitHub personal access token.

1. Validate the integration and check that its environment variables are set:

   ```bash
   dogsled extract validate github --check-env
   ```

## Generate an integration from OpenAPI

If an API publishes an OpenAPI document, `dogsled extract generate` writes an integration
and one resource for each `GET` endpoint. It reads a local file or an HTTPS URL.

To generate an integration for a small fictional inventory API, follow these steps:

1. Create `openapi.yaml`:

   ```yaml
   openapi: 3.0.3
   info:
     title: Inventory API
     version: '1.0'
   servers:
     - url: https://api.example.com/v1
   components:
     securitySchemes:
       apiKey:
         type: apiKey
         in: header
         name: X-API-Key
   security:
     - apiKey: []
   paths:
     /products:
       get:
         operationId: listProducts
         parameters:
           - { name: page, in: query, schema: { type: integer } }
         responses:
           '200':
             description: Products
             content:
               application/json:
                 schema:
                   type: array
                   items:
                     type: object
                     properties:
                       id: { type: integer }
                       name: { type: string }
                       price: { type: number }
                       updated_at: { type: string, format: date-time }
   ```

1. Generate the integration:

   ```bash
   dogsled extract generate openapi.yaml --integration inventory
   ```

   The output is similar to the following:

   ```text
   Generated extractor specs

     Integration: integrations/inventory.yml

     Resources: 1 files
       resources/inventory/list_products.yml              /products
   ...
   ```

1. Validate the generated files:

   ```bash
   dogsled extract validate inventory
   ```

The generated integration uses `api-key` authentication with the header from
`securitySchemes`, and it reads the key from `INVENTORY_API_KEY`. The resource maps each
response property to a typed column and detects page-number pagination from the `page`
parameter. The generator marks lines that need your review with `# REVIEW:`. To generate
only the operations that have certain tags, pass `--tags`. To print the YAML instead of
writing files, pass `--dry-run`.

To compare your edited files with a newer version of the OpenAPI document later, run
`dogsled extract check inventory --openapi openapi.yaml`. The command reports the
differences as drift.

## Request a new integration

If an API that you need is missing, open a connector request in
[GitHub Discussions](https://github.com/bobsled-inc/dogsled-core/discussions/new?category=connector-requests).
Include the API name, its authentication type, the objects that you need, and a
synthetic response sample.

## What's next

- [Extract from an API](extract-from-an-api.md): write an integration by hand, with
  authentication, pagination, and incremental loads.
- [Extract from paid APIs](billable-extracts.md): run the library integrations that
  charge for each request or match.
- [Run pipelines](run-pipelines.md): run integrations from `dogsled.yml`.
- [Connectors](../reference/connectors.md): see every library integration by category.
