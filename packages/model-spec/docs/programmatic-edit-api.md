# Programmatic edit API

The edit API changes a small part of a Model Spec YAML file, such as a column description,
a PII flag, or the SQL of a verified query, without rebuilding the whole file. It's for
coding agents, web UIs, and services that need granular edits.

The YAML files remain the source of truth. Each function reads the existing file, applies
one change with the comment-preserving document API of the `yaml` package, validates the
result with the Zod schemas that the compiler uses, and writes the file atomically.

> [!NOTE]
> The API is the subpath `@bobsled-inc/model-spec/edit` of the workspace package. The
> published `@bobsled-inc/dogsled` package doesn't export this subpath. For the
> published entry points, see [Library API](../../dogsled/docs/library-api.md).

## Import and results

Import the functions that you need:

```ts
import {
  addModelColumn,
  updateMetric,
  updateModel,
  updateSourceColumn,
} from '@bobsled-inc/model-spec/edit';
```

Every function returns an `EditResult`:

```ts
type EditResult<T> = { ok: true; data: T } | { ok: false; error: string };
```

A successful edit returns the path of the edited file and the serialized YAML:

```ts
type EditFileResult = {
  filePath: string;
  content: string;
};
```

## Options that every function accepts

| Option             | Description                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `projectDir`       | Required. The project folder.                                                                               |
| `sourcesDir`       | Limits the search for sources to this folder, relative to `projectDir`.                                     |
| `modelsDir`        | Limits the search for models to this folder.                                                                |
| `metricsDir`       | Limits the search for metrics to this folder.                                                               |
| `relationshipsDir` | Limits the search for relationships to this folder.                                                         |
| `vqsDir`           | Limits the search for verified queries to this folder.                                                      |
| `dryRun`           | When `true`, validates the edit and returns the content without writing the file.                           |
| `skipValidation`   | When `true`, skips validation. For more information, see [Preview and validation](#preview-and-validation). |

## Find the file to edit

The API doesn't read `model-spec.yml` or a fixed folder layout. It scans the project and
finds a spec by its declared `type` and `name`, in any folder. Names match without regard
to case. An override such as `sourcesDir` limits the scan to that folder:

```ts
updateSourceColumn({
  projectDir: '/repo/analytics',
  sourcesDir: 'warehouse-sources',
  sourceName: 'raw_customers',
  connection: 'ecom',
  columnName: 'EMAIL',
  patch: { description: 'Primary email address' },
});
```

A source is identified by `sourceName` and `connection`, so the same source name can
exist under several warehouse handles. If no spec matches, or more than one spec matches,
the function returns `{ ok: false, error }` and writes nothing. Problems in other files of
the project don't block the edit.

## Edit a source

Use the source functions for files of `type: source`:

| Function             | Options                                                                      |
| -------------------- | ---------------------------------------------------------------------------- |
| `updateSourceColumn` | `sourceName`, `connection`, `columnName`, `patch`                            |
| `addSourceColumn`    | `sourceName`, `connection`, `column` (`name`, `type`, and optional metadata) |
| `removeSourceColumn` | `sourceName`, `connection`, `columnName`                                     |
| `updateSource`       | `sourceName`, `connection`, `patch` (`description`, `trust_tier`)            |

The patch of a column can set the following metadata fields: `description`,
`semantic_role`, `tags`, `unit`, `format`, `pii`, `enum_values`, `examples`, `references`,
`business_rule`, `quality_notes`, `owner`, `deprecated`, and `embedding_candidate`.

```ts
const result = updateSourceColumn({
  projectDir: '/repo/analytics',
  sourceName: 'raw_customers',
  connection: 'ecom',
  columnName: 'EMAIL',
  patch: {
    description: 'Primary email address for customer communications',
    pii: true,
    semantic_role: 'email',
  },
});

if (!result.ok) throw new Error(result.error);
```

To remove a field, set it to `undefined`:

```ts
updateSourceColumn({
  projectDir,
  sourceName: 'raw_customers',
  connection: 'ecom',
  columnName: 'EMAIL',
  patch: { deprecated: undefined },
});
```

`removeSourceColumn` refuses to remove the last column, because a source needs at least
one column.

## Edit a model

Use the model functions for files of `type: model`:

| Function            | Options                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `updateModelColumn` | `modelName`, `columnName`, `patch` (`expr`, `type`, `primary_key`, `not_null`, and metadata)              |
| `addModelColumn`    | `modelName`, `column` (`name`, `expr`, and optional metadata)                                             |
| `removeModelColumn` | `modelName`, `columnName`                                                                                 |
| `updateModel`       | `modelName`, `patch` (`description`, `grain`, `tags`, `owner`, `trust_tier`, `source`, `materialization`) |

`removeModelColumn` refuses to remove the last column unless the model sets
`include_all_columns: true`.

```ts
addModelColumn({
  projectDir,
  modelName: 'stg_orders',
  column: {
    name: 'ORDER_YEAR',
    expr: "DATE_PART('year', ORDER_DATE)",
    description: 'Year the order was placed',
    semantic_role: 'time_dimension',
  },
});

updateModelColumn({
  projectDir,
  modelName: 'stg_orders',
  columnName: 'ORDER_DATE',
  patch: {
    expr: "DATE_TRUNC('day', ORDERED_AT)",
    type: 'DATE',
    not_null: true,
    description: 'Order date at day grain',
  },
});

updateModel({
  projectDir,
  modelName: 'fct_orders',
  patch: {
    description: 'Completed orders with revenue metrics',
    grain: ['ORDER_ID', 'ORDER_DATE'],
    tags: ['finance'],
    owner: 'data-eng',
  },
});
```

## Edit metrics, relationships, and verified queries

| Function             | Options                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `updateMetric`       | `metricName`, `patch` (`description`, `expression`, `model`, `models`, `synonyms`, `tags`) |
| `updateRelationship` | `relationshipName`, `patch` (`description`, `join_type`, `relationship_type`, `tags`)      |
| `updateVq`           | `vqName`, `patch` (`description`, `nlq`, `sql`, `tags`)                                    |

```ts
updateMetric({
  projectDir,
  metricName: 'gross_revenue',
  patch: {
    expression: 'SUM({fct_orders.NET_REVENUE})',
    synonyms: ['sales', 'revenue'],
  },
});

updateRelationship({
  projectDir,
  relationshipName: 'orders_customers',
  patch: { join_type: 'left' },
});

updateVq({
  projectDir,
  vqName: 'orders_by_month',
  patch: {
    sql: "SELECT DATE_TRUNC('month', ORDER_DATE), COUNT(*) FROM {fct_orders} GROUP BY 1",
  },
});
```

These functions check the shape of the edited file only. Cross-file checks, such as
whether the model of a metric exists, belong to `dogsled model validate`.

## Preview and validation

To validate an edit and get the new YAML without writing the file, set `dryRun: true`:

```ts
const preview = updateSourceColumn({
  projectDir,
  sourceName: 'raw_orders',
  connection: 'ecom',
  columnName: 'STATUS',
  patch: { enum_values: ['pending', 'shipped', 'delivered', 'cancelled'] },
  dryRun: true,
});
```

By default, every edit validates the serialized YAML before it writes. A validation
failure returns `{ ok: false, error }` and leaves the file unchanged.

The option `skipValidation: true` exists for migration tools that need an invalid
intermediate state. Don't use it for agent or UI edits.

## File safety

A write is atomic. Dogsled writes the content to a temporary file in the same directory,
and then renames it into place. To show a diff, use the returned `content` instead of
reading the file again.

Each call reads the latest file from disk, so sequential calls build on earlier writes:

```ts
const base = { projectDir, sourceName: 'raw_customers', connection: 'ecom' };

updateSourceColumn({ ...base, columnName: 'EMAIL', patch: { pii: true } });
updateSourceColumn({ ...base, columnName: 'PHONE', patch: { pii: true } });
updateSourceColumn({ ...base, columnName: 'NAME', patch: { pii: true } });
```

The API doesn't lock files and doesn't support transactions across files. For concurrent
editors, serialize the writes in your application.

## Guidance for UIs and agents

For a UI, follow these practices:

- Use `dryRun: true` for every form preview, and save by calling the same function
  without `dryRun`.
- Show `result.error` directly only to technical users. For other users, map validation
  errors to form fields where you can.
- If a user can change several files in one session, run `dogsled model validate` after
  the batch.

For a coding agent, follow these practices:

- Make one call for each user intent, such as one column description or one metric
  expression.
- Read the lineage before you remove a column or change an expression that downstream
  models use. For more information, see [Trace model lineage](lineage-quickstart.md).
- Don't use `skipValidation`, unless a migration restores validity with a second edit.
- Commit the YAML changes after validation, so that reviewers can inspect the exact
  change to the source of truth.
