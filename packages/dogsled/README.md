# @bobsled-inc/dogsled

`@bobsled-inc/dogsled` is the `dogsled` command line and library for Dogsled Core, an
open-source data engineering toolkit for you and your coding agent. Dogsled builds SQL
models on the tables that you already have, queries APIs as tables, resolves records
into entities, and describes what every table and metric means. When you need a
scheduled copy of the data, it also extracts from APIs, files, databases, and Model
Context Protocol (MCP) servers, and loads into DuckDB or your warehouse. You describe
each step in YAML and Markdown files that live in your repository.

Dogsled runs on your machine or in your CI system. It doesn't need a hosted account, and
it doesn't send telemetry to the maintainers.

## Install

Dogsled needs Node.js 24 or later. To install Dogsled in your project and check its
version, run the following commands:

```bash
npm install @bobsled-inc/dogsled
npx dogsled --version
```

Installing Dogsled in each project keeps its version and warehouse drivers with that
project. To install it globally instead, run `npm install -g @bobsled-inc/dogsled` and
then run `dogsled` without `npx`; install warehouse drivers globally too.

Warehouse drivers are optional. Install the ones you use next to Dogsled, for example
`npm install snowflake-sdk`. PostgreSQL support is included. For the driver that each
destination needs, see
[Install a warehouse driver](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/load-data.md#install-a-warehouse-driver).

## First steps

To create a project that uses a local DuckDB file, list the finance integrations, and
check the project, run the following commands:

```bash
npx dogsled init shop --duckdb
cd shop
npx dogsled integrations list --category finance
npx dogsled doctor
```

[Get started](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/getting-started.md)
continues from here: it loads a CSV file and a public API into DuckDB and builds a SQL
model.

## Documentation

- [Get started](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/getting-started.md):
  a 10-minute tutorial that needs no account or warehouse.
- [Documentation home](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/README.md):
  guides for extracting, loading, modeling, and running pipelines.
- [CLI reference](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/cli.md):
  every command and flag.
- [Security and data handling](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/security-and-data-handling.md):
  data flows, credentials, network access, and supply-chain controls.
- [Compatibility and support](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/compatibility.md):
  runtimes, warehouses, drivers, versions, and the security-fix window.
- [Release notes](https://github.com/bobsled-inc/dogsled-core/releases) and
  [support](https://github.com/bobsled-inc/dogsled-core/blob/main/SUPPORT.md).

## Library

Host applications can embed Dogsled through the package's subpath exports. The main
entry points are the following:

- `@bobsled-inc/dogsled/pipeline`: run a named pipeline of a project.
- `@bobsled-inc/dogsled/manifest`: generate and parse a project's pipeline manifest.
- `@bobsled-inc/dogsled/model-spec/project`: compile, run, validate, and test models.
- `@bobsled-inc/dogsled/resources`: look up and query resources during a request.
- `@bobsled-inc/dogsled/source-query`: query API-backed sources.
- `@bobsled-inc/dogsled/project-skills`: load and validate Project Skills and the
  Project guide.
- `@bobsled-inc/dogsled/connections`: integration schemas and secret interpolation.

For the main entry points and their functions, see the
[library API](https://github.com/bobsled-inc/dogsled-core/blob/main/packages/dogsled/docs/library-api.md).

## License

Apache-2.0. `THIRD_PARTY_NOTICES.md` lists the third-party code bundled in this
package.
