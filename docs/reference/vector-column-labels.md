# Vector column labels

A host application that supplies the embedding model, as described in
[Host-supplied embeddings](host-embeddings.md), can tell a pipeline run the exact model and
vector length for each vector column. Dogsled labels each column it fills with that model
and length, and a run with instructions doesn't write the vectors of another model into a
labelled column. Some writers are outside a run's control; see
[What a label can't guarantee](#what-a-label-cant-guarantee). The host keeps its own record
of each column; Dogsled keeps no state of its own.

## Give the instructions

Vector column instructions are an option of `runProjectPipeline` in
`@bobsled-inc/dogsled/pipeline`. Project files can't set them. The CLI options
`dogsled load vector-labels`, `dogsled load run --vector-plan`, and
`dogsled embed run --vector-plan` are internal steps that a pipeline run with instructions
runs; their files aren't a public format.

```ts
import { runProjectPipeline } from '@bobsled-inc/dogsled/pipeline';

const result = await runProjectPipeline({
  projectRoot,
  pipelineName: 'handbook',
  env,
  vectorColumns: {
    columns: [
      {
        table: 'handbook__handbook__chunks',
        column: 'text_embedding',
        model: 'acme-embed-1',
        dimensions: 1024,
      },
    ],
  },
});
```

The loader names a table with the pipeline's `table_prefix`, which is `<pipeline>__` unless
the project sets it, followed by the stream. A document resource `handbook` sends its chunks
in the stream `handbook__chunks`, so in the pipeline `handbook` the table is
`handbook__handbook__chunks`.

`vectorColumns.columns` holds one instruction for each vector column that the run loads:
each column of the embed block whose resource the run selects. A run that selects only some
resources, with the `resources` option, needs no instruction for the columns of the others,
ignores any instruction for them, and doesn't report them. If a stream that the run didn't
plan for sends a vector column anyway, the embed stage fails the run before it loads a row of
that stream.
An instruction takes the following fields:

| Field        | Description                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `table`      | The table, as the loader names it: the pipeline's `table_prefix` and the stream, or the stream's table override.                 |
| `column`     | The vector column, such as `text_embedding`.                                                                                     |
| `model`      | The exact model to embed with: 1 to 200 printable ASCII characters without quotes, backslashes, or backticks.                    |
| `dimensions` | The vector length of that model: 1 to 16384.                                                                                     |
| `adopt`      | Optional. `true` labels a column that has no comment with this model, and embeds into it. See [Adopt a column](#adopt-a-column). |
| `move`       | Optional. Moves the column to another model. See [Vector column moves](vector-column-moves.md).                                  |

For any other field, a value that breaks these rules, or two instructions for the same
column, `runProjectPipeline` throws an error with exit code 2 before it starts anything.
A vector column that the run loads without an instruction fails the run before it embeds
anything.

Instructions apply to a pipeline whose embed block has `provider: host` and whose one
destination has the type `snowflake`, `bigquery`, `postgres`, `clickhouse`, or `databricks`.

- With an embed block of another provider, `runProjectPipeline` throws an error with exit
  code 2 before it starts anything, so that provider's vectors never reach a labelled column.
- Without an embed block, the run embeds nothing and ignores the option.
- With several destinations or a staged load, `runProjectPipeline` throws an error with
  exit code 2 before it starts anything.
- With another destination type, the run fails before it embeds anything.

Without the option, a run reads and writes no label, sends no `model` in its embedding
requests, and writes the same output as before.

## The label

The label is the column's comment on PostgreSQL, Snowflake, ClickHouse, and Databricks, and its
description on BigQuery. It has the following form:

```text
dogsled-embed v1: model=<model>, dims=<dimensions>
```

For example, `dogsled-embed v1: model=acme-embed-1, dims=1024`. Any other comment is no
Dogsled label.

### ClickHouse and Databricks

> [!WARNING]
> Databricks support has not been tested on a live workspace yet. Its statements are checked
> against the documentation and by unit tests only. ClickHouse is tested against a live
> server.

On ClickHouse a vector column is `Array(Float32)` and on Databricks it is `ARRAY<FLOAT>`. Neither
type carries a length, so Dogsled can't tell the length of an unlabelled column, and the plan
reports it as unknown, as it does on BigQuery. A row without a vector holds an empty array,
which Dogsled writes, and a check for "a row holds a vector" looks for a non-empty array. A
vector that holds anything but numbers that fit a 32-bit float is refused.

**ClickHouse.** A label is the column's comment, and it is written with `alter_sync = 2`, so on
a replicated table every replica has it before Dogsled reads it back. That wait lasts as long as
ClickHouse's timeout for an inactive replica. The destination's
`database` name must be made of letters, digits, and underscores. Moves and rebuilds drop and add
a column with plain `ALTER TABLE`. A table with a vector index (made with `vectorIndex: true`) has
a length check on the column too. Dogsled finds out from the table, once, whether a vector
column has an index: a missing vector is an error there instead of an empty array, and
ClickHouse can't drop such a column, and a rename would remove the index and the check without
a word. A run that needs a drop or a rename on such a column stops before it changes anything
and says so. For a table with vector columns Dogsled reads `system.columns` and
`system.data_skipping_indices`, so the ClickHouse user needs read access to both.

**Databricks.** Labels need Unity Catalog: a label is the column's comment, read from
`system.information_schema.columns` of the destination's catalog, and `hive_metastore` has no
rows there. A Delta table can drop or rename a column only with column
mapping, and Dogsled doesn't turn it on, so a run that needs to drop or rename a column on
Databricks stops before it changes anything and says so, also for a table that already has
column mapping. The plan step refuses what it can see before extract, before the embed stage
embeds anything: a move, a cleanup, and a rebuild when the destination's load strategy is a
full refresh. A full refresh that only the source's SCHEMA declares can't be seen then, because
the same plan serves an append, which loads the column as it is; the load checks it, after
embedding, and streams loaded earlier in the run stay loaded. Set the destination's load
strategy explicitly to get the early check. Labelling, adopting a column, and loading into it work.
Databricks names are lower case, and a name matches whatever its case. Text values are written
with the escapes that Databricks documents (`\\`, `\'`, `\n`, `\r`, `\t`, `\b`). A NUL or a form
feed goes in as it is, because Databricks documents no escape for them that is safe. An insert
holds up to 500 rows and about 4 MiB of SQL, measured on the rows as written, so longer vectors
mean fewer rows per statement.

## How a run treats each column

A run with instructions goes through the following steps:

1. Before the embed stage starts, the pipeline runs `dogsled load vector-labels` with the
   destination options of the run. It reads the comments of the run's tables in one
   metadata query for up to 1,000 tables, plus one `DESCRIBE TABLE` on Snowflake for each
   table with an unlabelled or mismatched column, and compares each vector column's label
   with its instruction. It writes no label or table. Like a load, it can create the
   destination's schema or dataset when it's missing.
1. The embed stage asks the host for each instructed model, as described in
   [Requested models](host-embeddings.md#requested-models). It never connects to the
   warehouse.
1. The load stage checks that each vector column in a stream's schema carries its
   instructed model and length. After it creates or changes the table, it writes the label
   of a column that takes vectors and has none: a new column, an adopted column, or a
   column whose label a full refresh removed. If another run labelled the column with
   another model before this check, the load stops before it writes a row into that table,
   and you can run the pipeline again. On Snowflake, BigQuery, ClickHouse, and Databricks,
   Dogsled reads a label it wrote back once more, at the run's first state save after the write or at the end of its
   input when no state comes first, and on BigQuery also once before the run first deletes
   or loads rows of the table, because its load job writes the label again (a conflict found
   there changes no row). On both, another run's label can appear after rows were loaded.
   If it appears before that state-save read, the run fails there, before it saves that
   state; the rows it loaded stay, states it saved earlier stay saved, and you need a full
   refresh. A label that appears later isn't caught by this run, only by the next run's
   check. See [What a label can't guarantee](#what-a-label-cant-guarantee). On Snowflake,
   the load also reads the labels before each change that can replace the table, because a
   replaced table loses its comments.

Each column gets one of the following label states:

| Label state | Column                                                                                                                               | Vectors                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `written`   | Doesn't exist yet, or a full refresh drops it and builds it again ([Full refresh](#full-refresh)). The run creates it and labels it. | The instructed model.                                                       |
| `matched`   | Has a label with the instructed model and length.                                                                                    | The instructed model.                                                       |
| `mismatch`  | Has a label with another model or length.                                                                                            | None, unless the load is a full refresh. Rows get null vectors, text loads. |
| `missing`   | Has no Dogsled label.                                                                                                                | None, unless the load is a full refresh. Rows get null vectors, text loads. |
| `adopted`   | Had no comment, and the instruction adopts it.                                                                                       | The instructed model. The run labels it.                                    |

In a load that is no full refresh, a column in the `mismatch` or `missing` state keeps its
type and length: the load writes null vectors into it and doesn't change the table for it.

The embed block's `model` doesn't change the model a column gets. To give a column another
model, use a [move](vector-column-moves.md), or load it into a new column or table.

### Adopt a column

A vector column that a run without instructions loaded has no label, and the vectors in it
can be of any model. Set `adopt: true` only when the instruction's model made every vector
in the column: Dogsled can't check it.

On PostgreSQL, a label write doesn't overwrite a comment that Dogsled didn't write, unless
someone else commits one in the short gap between Dogsled's check and its write: the lock
that the label write takes holds off other Dogsled runs only. On Snowflake, BigQuery,
ClickHouse, and Databricks, Dogsled checks for such a comment just before it writes the label, which leaves a similar
window; see
[What a label can't guarantee](#what-a-label-cant-guarantee). A full refresh that
replaces the table can remove other comments, and Dogsled doesn't restore them. A column
whose comment or description is
other text stays `missing`, also with `adopt: true`, and the run reports the null reason
`foreign_comment`. Its rows get null vectors, and their text loads. To adopt such a column,
clear its comment first. A blank comment counts as no comment.

### Full refresh

A full refresh replaces every row of the table, so it can't mix the vectors of two models in
a column. A load counts as a full refresh in the same cases as for a
[move](vector-column-moves.md#how-a-move-finishes): the run's `fullRefresh` option, the
`load_strategy` of the destination or the pipeline, or the resource's own, such as a document
resource that reads every file each run. The embed and load stages decide it from the same
stream schema, so they always agree.

In a full refresh, every instructed column that has a vector column in the table ends up
with the instructed model's vectors and label, whatever it held before:

| Column before the run                                   | In a full refresh                                                                      |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| No column, or a label with the instructed model         | As before: the run creates the column, or keeps it and embeds.                         |
| No label (`missing`)                                    | Rebuilt: the load drops the column, adds it with the instructed length, and labels it. |
| A label with another model or length (`mismatch`)       | Rebuilt.                                                                               |
| A comment that Dogsled didn't write (`foreign_comment`) | Rebuilt. The comment goes with the old column, and the log line says so.               |

`adopt` has no meaning in a full refresh: a column without a label holds vectors of a model
that nobody knows, so it is always rebuilt. `adopt` only matters in a load that is no full
refresh. That load behaves as described above, and a run without instructions changes
nothing. There is no option for this behaviour.

### What a rebuild does, and when

A rebuild changes the table in this order, on PostgreSQL, Snowflake, and BigQuery, so that a
run that stops part-way never leaves the old vectors under the new label. All of it happens
when the stream's SCHEMA arrives, before the first row:

1. Just before the drop, the load reads the column's comment again and decides as the plan
   did. If another run labelled or commented the column since the plan, the load stops
   before it changes anything. On PostgreSQL the drop also checks this again, under a lock on
   the table, in the same transaction. Snowflake, BigQuery, and ClickHouse check again just
   before the drop too, but without a lock. Databricks never drops a column; see below.
1. The load replaces the column: it drops it and adds it again with the type and the
   instructed length of the SCHEMA, as the destination maps that type. On PostgreSQL this is
   one statement, so the table is never without the column. On Snowflake, BigQuery, and
   ClickHouse it is a drop and then an add. The old vectors are gone, and so is everything that hung on the old
   column: its comment, its indexes, and any grants, tags or policies on it. Create those
   again if you need them. If the warehouse refuses to drop the column, for example because a
   PostgreSQL view uses it, the run stops and that column is unchanged. Other columns of the same
   table may already have been replaced in this run. Dogsled recognises the refusal by its
   SQLSTATE, `2BP01`.
1. The load prepares the table. It finds a table that already fits the SCHEMA, under every
   schema behavior (`evolve`, `strict` and `freeze`), because the column is back.
1. The load writes the label. On BigQuery the load job's schema carries the same label.
1. The rows load, and the embed stage embeds every one of them with the instructed model.

On Snowflake, BigQuery, and ClickHouse the drop and the add are two statements. A run that stops between
them, or whose add fails, leaves the table without the column. With schema behavior `evolve`,
the next run adds it. With `strict` or `freeze` it can't, so the run says so: the column was
dropped and couldn't be added again, with the warehouse's reason. Add the column yourself with the type of the SCHEMA
(`VECTOR(FLOAT, n)` on Snowflake, `ARRAY<FLOAT64>` on BigQuery, `Array(Float32)` on ClickHouse), or run once with `evolve`, and
then run the full refresh again.

Until the first rows load, the table's old rows are still there, without vectors in this
column. If the run stops in that time, run the full refresh again: a run that is no full
refresh only embeds new rows, so it would not fill the old ones. A run that stops after step 4
leaves a column with the new label and an empty table or part of the new rows. A restart of a
full refresh doesn't drop the column again: its label then matches. When the restored state of
the run says that the table's rows were already replaced and the column still needs a rebuild,
the load refuses to drop it, because it would drop vectors loaded since. Clear the loader
checkpoint of the run for that table, and run the full refresh again.

A working column that an earlier move left behind stays in a rebuild. It is a Dogsled column
that the next run's clean-up drops, as without a rebuild.

### Nothing is deleted for a model that doesn't work

A full refresh of a table that already has the column checks the instructed model before the
embed stage writes the stream's schema:

- If the host says the model is unavailable, or gives it another length than the
  instruction, the run stops with exit code 1 and a message that names the column, the table,
  and the model, and says that nothing in the table changed. This also applies to a column
  whose label matches, because a full refresh would otherwise replace its rows with null
  vectors.
- Before a rebuild, and before a [move](vector-column-moves.md) drops any column, the working column or only a leftover next column included, the embed
  stage embeds one short fixed text with the model, once per model and run, through the
  normal client and its retries. With a host's `retryBudgetSeconds` this can take up to that
  long. If it fails, the run stops in the same way, and the message holds the client's error
  code, never the host's text. This test text counts in neither `rowsEmbedded` nor
  `charactersEmbedded`.

A new table, or a new column, has nothing to lose: it behaves as before. A table with a
[table ownership marker](#tables-with-an-ownership-marker) behaves as before too, where a
column in the `mismatch` or `missing` state gets null vectors.

#### Tables with an ownership marker

A table that has an ownership marker keeps its column as it is in a full refresh: a column in
the `mismatch` or `missing` state gets null vectors, and the load changes no column.

#### Other warehouse notes

PostgreSQL and Snowflake keep a column's comment through a full refresh that truncates the
table. When a full refresh recreates the table, the load writes the label again. On
BigQuery, the load job that replaces a table keeps the label in its schema, also for a
column in the `mismatch` state. That load job removes the descriptions of other columns, and
a column comment that Dogsled didn't write. On BigQuery,
Dogsled changes a table's labels only when it creates or adopts a column, or when a load
finds a label missing, to stay within BigQuery's limits on table changes.

## Reports

For each vector column, the embed stage logs one `embedding.vector_column` event. The
event's level is `info` when the column took vectors, or is moving and its target model took
vectors, and `warn` otherwise:

```json
{
  "_v": 1,
  "type": "LOG",
  "level": "info",
  "message": "Vector column \"text_embedding\" of table \"handbook__handbook__chunks\" uses model \"acme-embed-1\" (label written): 12 rows embedded",
  "time": "2026-01-01T00:00:00.000Z",
  "event": "embedding.vector_column",
  "attributes": {
    "stream": "handbook__chunks",
    "table": "handbook__handbook__chunks",
    "column": "text_embedding",
    "sourceColumn": "text",
    "model": "acme-embed-1",
    "dimensions": 1024,
    "label": "written",
    "foundLabel": null,
    "requestedModel": null,
    "rowsEmbedded": 12,
    "rowsRefused": 0,
    "rowsWithoutVector": 0,
    "nullReason": null,
    "charactersEmbedded": 5400
  }
}
```

`runProjectPipeline` returns the same attributes in `result.vectorColumns` when the run had
the option and succeeded. The report says what the warehouse holds after the run:

- A run that fails or is cancelled returns no `vectorColumns`. Keep your record as it was;
  the column's label stays the truth for the next run.
- The list has one entry for each planned column whose table the load prepared, after the
  load checked or wrote its label. The plan holds only the columns of the resources the run
  selects. A column whose stream sent no SCHEMA, so that the run
  didn't create or touch its table, isn't listed: nothing changed for it.
- Dogsled takes the reports only from the embed stage and the confirmations only from the
  load, checks each against the plan, and fails the run when they don't match.

Every attribute but `move` and `rebuilt` is always present. A rebuilt column reports the label
state `written`, the number of rows it embedded, and `nullReason: null`; the log line says in
plain words that the full refresh dropped the column and built it again, and why. The test text
of a full refresh counts in no attribute.

| Attribute            | Value                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream`, `table`    | The stream and the table that the column belongs to.                                                                                         |
| `column`             | The vector column.                                                                                                                           |
| `sourceColumn`       | The column that the vectors are made from.                                                                                                   |
| `model`              | The instructed model.                                                                                                                        |
| `dimensions`         | The instructed length.                                                                                                                       |
| `label`              | The label state.                                                                                                                             |
| `foundLabel`         | For `mismatch`, the `model` and `dimensions` of the column's label. Otherwise `null`.                                                        |
| `requestedModel`     | The embed block's `model` when it differs from the instructed model. Otherwise `null`.                                                       |
| `rowsEmbedded`       | Rows that got a vector.                                                                                                                      |
| `rowsRefused`        | Rows whose text the host refused one by one, as `rejected` results. Their vectors are null.                                                  |
| `rowsWithoutVector`  | Rows with text that got a null vector because the column wasn't usable this run, or because its request was refused.                         |
| `nullReason`         | Why the column stopped taking vectors, from the following table, also when earlier rows got vectors. `null` when it took vectors throughout. |
| `charactersEmbedded` | Characters of the texts sent for the column, in JavaScript string units (UTF-16).                                                            |
| `move`               | Only in `result.vectorColumns`, for a column whose instruction has `move`. See [moves](vector-column-moves.md#reports).                      |
| `rebuilt`            | Optional. Only when a full refresh dropped the column and built it again: `label_missing`, `model_mismatch`, or `foreign_comment`.           |

| Null reason           | Meaning                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `model_mismatch`      | The column's label names another model or length.                                                                 |
| `label_missing`       | The column has no comment, and the instruction doesn't adopt it.                                                  |
| `model_unavailable`   | The host couldn't embed with the instructed model, before or during the run. The run used no other model.         |
| `dimensions_mismatch` | The host's first response for the instructed model declares another length than the instruction.                  |
| `foreign_comment`     | The column has a comment that Dogsled didn't write, so it takes no vectors, with or without `adopt`.              |
| `moving`              | The column is moving to another model; its working column takes the vectors. See [moves](vector-column-moves.md). |

Rows whose text is null, empty, or blank get a null vector and count in neither
`rowsRefused` nor `rowsWithoutVector`. When a later response for the model declares another
model or length, the model takes no more texts in the run: the later rows of its columns get
null vectors, with the null reason `model_unavailable`. The run fails only when a vector's
length differs from the length that its own response declares.

A run with instructions also counts `embedding_characters_sent` in its `METRIC` messages:
the characters of every text that it sent.

### Null vectors in merge and incremental runs

A column that takes no vectors in a `merge` or incremental run gives each row that the run
loads a null vector, also a row that had a vector before. That happens when the host refuses
the model, and for a column in the `mismatch` or `missing` state, including one with the null
reason `foreign_comment`. Later incremental runs don't load those rows again, so their vectors
stay null. Once the column takes vectors, run a full refresh to fill them back in. A full
refresh also rebuilds a column in the `mismatch` or `missing` state, so it fixes such a column
in the same run. In a
`merge` load, loading those rows again also replaces them. In an `append` load, it adds
duplicate rows and leaves the null vectors, so use a full refresh.

## Not supported yet

- Staged loads and runs with several destinations.
- Concurrent runs into one table. Run one pipeline at a time for each table; see the next
  section for what Dogsled checks.

## What a label can't guarantee

A label says which model a run with instructions used. It holds only when every writer to
the table is such a run, one at a time:

- A run without `vectorColumns`, such as the same pipeline started from the CLI, reads no
  label. It writes its own model's vectors into a labelled column. It doesn't write labels,
  but its full refresh can remove them: on BigQuery the load job that replaces the table
  does, and on Snowflake a full refresh that replaces the table does. A later run with
  instructions then finds no label: the column is `missing`, or `adopted` when the
  instruction adopts it, which is right only when that model made every vector in it.
- Concurrent runs into one table. On PostgreSQL, label writes of one table take a lock, and
  a label is written only over an empty comment or the same label, so the second of two
  runs with different models stops before it loads a row. Dogsled doesn't write labels
  conditionally on Snowflake, BigQuery, ClickHouse, and Databricks: it reads a label back after writing it, once more
  at the run's first state save after that or at the end of its input, and on BigQuery also
  before the run first deletes or loads rows of the table, and fails the run when another
  model's label has appeared by then. Rows that the run loaded before that check stay in the
  table; run a full refresh to replace them. A label that appears after the last of these
  reads isn't caught by that run, only by the next run's check. A BigQuery load job writes
  its run's label, so of two BigQuery runs that load one table at once, the last load
  decides the label.
- A comment that someone writes between Dogsled's check and its label write is overwritten
  by the label, on every warehouse.
- `adopt` is trusted: Dogsled can't check which model made the vectors already in a column.
- A label is a plain comment or description. Anyone who can change comments on the table
  can edit or remove it.
