# @bobsled-inc/connections

The `@bobsled-inc/connections` package holds the connection code that Dogsled
packages share: the YAML schemas for warehouse integrations and targets,
`${{ env.NAME }}` secret interpolation, and the dispatcher that picks a SQL runner
for a connection. This page describes the package for contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own, so applications import it from `@bobsled-inc/dogsled/connections`.

## Where it fits

`@bobsled-inc/extractor`, `@bobsled-inc/loader`, `@bobsled-inc/model-spec`,
`@bobsled-inc/entity-graph`, `@bobsled-inc/embedder`, `@bobsled-inc/ai`, and the
`dogsled` CLI use this package. It covers warehouse integrations for Snowflake,
BigQuery, PostgreSQL, Databricks, DuckDB, and ClickHouse. API integrations use the
schemas in `@bobsled-inc/extractor`.

## Exports

The package exports the following groups:

- **Schemas:** `IntegrationFileSchema`, a schema for each warehouse, and
  `TargetFileSchema`.
- **Loaders:** `loadIntegration`, `loadIntegrationDirectory`, and `loadTarget`.
- **Secrets:** `interpolateSecrets`, `EnvSecretResolver`, and
  `withDeclaredSecretNames`.
- **Runners:** `resolveRunner`, which tries custom runners before the built-in ones,
  and `CustomRunnerRegistry`.

## Secret interpolation

Every environment variable that an integration resolves must be listed in its
`auth_env_vars`. To interpolate a partial object, pass the integration's list:

```typescript
interpolateSecrets(value, resolver, { authEnvVars: integration.auth_env_vars });
```

`interpolateSecrets` is asynchronous. It throws a validation error for an undeclared
name instead of resolving it.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/connections build
pnpm --filter @bobsled-inc/connections typecheck
pnpm --filter @bobsled-inc/connections test:unit
```

## Related documentation

- [Project files](../../docs/reference/project-files.md): the fields of integration
  and target files.
- [Environment variables](../../docs/reference/environment-variables.md): how
  Dogsled reads credentials.
