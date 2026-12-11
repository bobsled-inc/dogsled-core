# Vector column moves

A host application that gives a run [vector column instructions](vector-column-labels.md)
can move a labelled column to another embedding model. Search keeps using the current model
until the column holds the new one. Dogsled keeps the whole state of a move in the
warehouse: the column, a working column next to it, and their labels. The host's own record
follows the run's report.

## Start a move

Add `move` to the column's instruction. `model` and `dimensions` still name what the column
holds; `move` names the target:

```ts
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
        move: { model: 'acme-embed-2', dimensions: 1536, path: 'fill' },
      },
    ],
  },
});
```

| Field             | Description                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `move.model`      | The target model, with the same rules as `model`.                                                                                                   |
| `move.dimensions` | The target model's vector length: 1 to 16384.                                                                                                       |
| `move.path`       | Required. `fill`: search keeps the current model until the column holds the target model. In this version a `fill` move finishes by a full refresh. |

The target must differ from `model` in its id or its length. Give the same `move` on every
run until the report says the move is `ready`, then give the target as `model` and drop
`move`. Dropping `move` earlier cancels the move.

## How a move finishes

A move finishes in the first run whose load of the table is a full refresh. A load is a full
refresh when the run sets `fullRefresh: true`, when the destination or the pipeline sets
`load_strategy: full_refresh`, or when the resource sends its rows as a full refresh. A table that loads as a full refresh on every run,
for example a resource without an incremental cursor, finishes a move in its next run.

In that run, Dogsled drops the working column if there is one, replaces the column with one
of the target model's length before it loads a row, and embeds every row with the target
model.

A full refresh replaces the column before it loads a row. Dogsled proves the target model
first: if the host says the target model is unavailable or has another length, or if one short
test text embedded with the target model fails, the run stops with exit code 1 before it
changes the table (see
[Full refresh](vector-column-labels.md#full-refresh)). It's still wise to run a full refresh
only after a run that shows the target working: a report whose `move.charactersUsed` is above
0, whose `move.targetNullReason` is `null`, and whose `move.targetRowsRefused` is 0. A
`blocked` run sends nothing to the target model, so it shows nothing about it. A model that
works for the test text can still refuse some texts later in the run; those rows get null
vectors.

A run with `fullRefresh: true` doesn't apply a resource's own `load_strategy`, so it
finishes every move. Without it, a resource's own `load_strategy` decides: for example, a
resource with a key and no incremental cursor whose own `load_strategy` is `merge` loads as
a merge, and its move stays `filling` with `needsFullRefresh: true`. When `dogsled load run`
is used directly, a stream's `--stream-load-strategy` wins over `--load-strategy
full_refresh` in the same way.

If a full refresh stops part-way, run it again. The load replaces the column when the
stream's SCHEMA arrives; until the first rows load, the old rows are still there, without
vectors in the column. An incremental run after a stopped one reports the move `ready`, but
the rows that the full refresh didn't rewrite hold null vectors. A restarted full refresh
keeps a column that already has the target's label.

## The working column

Until a move finishes, a load that isn't a full refresh keeps a working column named
`<column>__next` (`COL__NEXT` on Snowflake, which upper-cases names) with the target model's
length, labelled with the target model. During a move:

- New and changed rows get the target model's vector in the working column, and a null
  vector in the column, with the null reason `moving`. A row's text is sent once, with the
  target model only, within the target model's own text limit, so new rows can't be found by
  meaning until the move finishes.
- Rows that a load doesn't write again keep their vectors of the current model in the
  column. A row that a load writes again, such as a changed row in a merge, gets a null
  vector there.
- The working column's label can carry a second line that Dogsled uses for its own
  bookkeeping. A run compares the first line with the target model's label; a second line
  must be Dogsled's own, or the comment counts as one that Dogsled didn't write.

Dogsled doesn't yet fill the rows that a column already has. In this version a `filling`
move finishes only by a full refresh.

Dogsled treats a column named `<column>__next` that has a Dogsled label as the working
column of a move of `<column>`, unless the run declares a vector column of that name. If you
stop declaring such a column while `<column>` has an instruction, the next run can drop it,
or rename it to `<column>`, as a working column left over (see the end of
[What a run does](#what-a-run-does)).

## Changes to the table

The load stage makes every change before it prepares the table. Just before each change it
reads the labels again and decides again from them. If they no longer give the same
changes, for example because another run changed them, the load stops before it changes
anything more, and you can run the pipeline again. A working column whose label names
another Dogsled model is a working column for another target either way, so a run that
plans to drop it still drops it. A change that the warehouse refuses fails the run's load.
Every change is safe to repeat, so a run that stops between two changes is finished by the
next run from the columns and labels alone.

Moves aren't supported yet on a table with an ownership marker (`table_ownership_marker`, or
`--stream-table-ownership-marker`). A run with a move for such a table stops with exit code 2
before it changes anything. So does a run without `move` that would drop or rename a working
column left over (see the end of [What a run does](#what-a-run-does)), such as the working
column of a move that you cancelled by removing `move`. For a move, remove `move` or load
the stream without the marker. For a working column left over, drop it yourself, or load the
stream once without the marker so that the run drops or renames it.

If a full refresh stops after it adds the column again and before it labels it, the column
has no label (it has the target's length, and no vectors) and the working column is gone. A load that is no full refresh reports
`conflict` (`label_missing`) and changes nothing, because Dogsled never takes over a column
without a label on its own. Run the full refresh again: a full refresh replaces a column that
has no label, with another comment, or with a third model's label, and the report says
`rebuilt` with the reason. Without `move`, a full refresh does the same for a column that
has no label of the instructed model (see
[Full refresh](vector-column-labels.md#full-refresh)).

On PostgreSQL, each change is one statement that waits at most five seconds for the table's
lock, takes the lock that label writes use, reads both labels again, checks again that a
column it drops as empty holds no vector, and changes the table only if all of that still
matches. On Snowflake and BigQuery, the read and the change are separate statements, so a
run that changes the same table between them can still race with the change: run one
pipeline at a time for each table, as for labels (see
[What a label can't guarantee](vector-column-labels.md#what-a-label-cant-guarantee)).

On BigQuery, a table that had a column dropped can't be read with legacy SQL, queried
through a wildcard table, accelerated by BI Engine, or copied until the table is rewritten,
for example by a full refresh.

## What a run does

A run decides each moving column from the labels of the column (COL) and its working column
(NEXT). In the following tables, A is the instruction's `model`, B is the move's target, C
is any other Dogsled label, "none" is no comment, "other" is a comment that Dogsled didn't
write, and "-" is no column.

In a load that isn't a full refresh:

| COL   | NEXT                | This run                                                                              | Phase       |
| ----- | ------------------- | ------------------------------------------------------------------------------------- | ----------- |
| -     | -                   | Creates COL labelled B and embeds B.                                                  | `ready`     |
| A     | -                   | Adds NEXT labelled B. New rows: B in NEXT, null in COL.                               | `started`   |
| A     | B                   | New rows: B in NEXT, null in COL.                                                     | `filling`   |
| A     | A or C              | The target changed: drops NEXT, then as `started`.                                    | `restarted` |
| -     | B                   | A swap stopped after dropping COL: renames NEXT to COL and embeds B.                  | `swapped`   |
| none  | B                   | A load added COL again during a swap: if COL holds no vector, drops it, then renames. | `swapped`   |
| none  | B                   | As above, but COL holds vectors: no change. COL is `missing`.                         | `conflict`  |
| B     | any Dogsled label   | Drops NEXT, a working column left over. COL takes B.                                  | `ready`     |
| B     | - or not Dogsled    | COL takes B.                                                                          | `ready`     |
| C     | any                 | No change. COL is `mismatch`.                                                         | `conflict`  |
| other | any                 | No change. COL is `missing`.                                                          | `conflict`  |
| none  | anything but B      | No change. COL is `missing`.                                                          | `conflict`  |
| A     | none or other       | No change. COL takes null vectors.                                                    | `conflict`  |
| -     | A, C, none or other | No change.                                                                            | `conflict`  |

In a load that is a full refresh, the move finishes. A full refresh replaces every row, so
it needs no working column, and it replaces COL whatever it holds. A working column that
Dogsled labelled goes too, unless the run declares a vector column of that name. Its report
says `rebuilt` when COL had no Dogsled label, another comment, or a third model's label:

| COL               | NEXT             | This run                                                                                             | Phase   |
| ----------------- | ---------------- | ---------------------------------------------------------------------------------------------------- | ------- |
| -                 | -, none or other | Creates COL labelled B and embeds B.                                                                 | `ready` |
| -                 | A, B or C        | Drops NEXT, then creates COL labelled B and embeds B.                                                | `ready` |
| A                 | -, none or other | Drops COL and adds it again labelled B, then embeds B.                                               | `ready` |
| A                 | A, B or C        | Drops NEXT and COL, then adds COL labelled B and embeds B.                                           | `ready` |
| B                 | -, none or other | Keeps COL, which already has the target's label, and embeds B. A restarted full refresh finds it so. | `ready` |
| B                 | A, B or C        | Drops NEXT and keeps COL.                                                                            | `ready` |
| none, C, or other | any              | As for A, and the report says `rebuilt`: `label_missing`, `model_mismatch`, or `foreign_comment`.    | `ready` |

The empty column of a swap that a load interrupted (none, with NEXT labelled B) needs no
special case in a full refresh: it is an unlabelled column like any other, so the run drops
NEXT and COL, adds COL labelled B, and reports `rebuilt: label_missing`. The load replaces a
column with one statement on PostgreSQL, and with a drop and an add on Snowflake and
BigQuery, so the table keeps a column of the SCHEMA's type under every schema behavior.

A full refresh also finishes a move that would be a conflict otherwise, whatever its reason. It never drops a column that the run declares as a vector column itself.
The test text of [Full refresh](vector-column-labels.md#full-refresh) comes first: the
changes happen only when the target model works.

A load that isn't a full refresh never drops a column without a Dogsled label, except a
column it checked as holding no vector in the rows for a swap that a load interrupted. To
take over a column without a label there, use [`adopt`](vector-column-labels.md#adopt-a-column).

A table left with COL unlabelled and holding vectors next to a NEXT labelled B is checked
again on every run. The check stops at the first vector on PostgreSQL and Snowflake. On
BigQuery each check bills a scan of COL, so fix such a table rather than leave it.

Without `move`, nothing changes, except for a column named `<column>__next` that has a
Dogsled label and that the run doesn't declare: the run treats it as a working column left
over and

- drops it when COL holds the instructed model: the host cancelled the move;
- renames it to COL when COL is missing and it holds the instructed model: a rename that
  stopped part-way;
- otherwise leaves it alone.

### Keyless tables

A working column needs each row to be found again by its key: the stream's
`key_properties`, or the `chunk_id` of a document resource's chunks and the
`document_version_id` of its documents. A table without one is keyless. In a load of a
keyless table that isn't a full refresh, a move that would keep a working column (`started`,
`filling` or `restarted`) makes no change: the column keeps its current model and takes
vectors as without `move`, and the report says `blocked` with `needsFullRefresh: true`. A
full refresh finishes it as for any other table.

### Conflicts

In a load that isn't a full refresh, a move in `conflict` changes nothing, and the column behaves as it would without `move`:
it takes the current model's vectors when its label names that model, and null vectors
otherwise. A full refresh solves every conflict: a load that is a full refresh replaces the column and
ends `ready`, so `needsFullRefresh` is `true` for a conflict. `reason` says why:

| Reason                 | Meaning                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `working_column_taken` | The name `<column>__next` belongs to a column that isn't Dogsled's, or the labels don't fit a move. |
| `model_mismatch`       | COL's label names a model other than A and B.                                                       |
| `label_missing`        | COL has no label and isn't the empty column of an interrupted swap.                                 |
| `foreign_comment`      | COL has a comment that Dogsled didn't write.                                                        |
| `name_too_long`        | On PostgreSQL, `<column>__next` would be longer than 63 bytes.                                      |

A run also refuses a move when the embed block names another column under the working
column's name. A stream that sends a `BATCH` message for a column whose move keeps a working
column fails the run's embed stage before it embeds anything. The only changes such a run
can have made add the working column or drop one for another target. In a full refresh, or
when the move is `blocked`, a `BATCH` message embeds as for any other column.

## Reports

A moving column's report in `result.vectorColumns` describes the column and gains `move`.
The working column isn't reported on its own. While the column takes null vectors for the
move, its `nullReason` is `moving`. Its event's level is `info`, or `warn` when the target
model was unavailable, had another length, or refused rows. Without `move`, a report has no
`move` attribute.

| Attribute                      | Value                                                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `move.kind`                    | `fill`, or `full_refresh` for a load that is a full refresh, which finishes the move in that run. In this version a `fill` move finishes by a full refresh. |
| `move.targetModel`             | The target model.                                                                                                                                           |
| `move.targetDimensions`        | The target length.                                                                                                                                          |
| `move.phase`                   | Where the move stands after the run, from the tables above, or `blocked`.                                                                                   |
| `move.reason`                  | For `conflict`, why. Otherwise `null`.                                                                                                                      |
| `rebuilt`                      | Not part of `move`: on the column's report, when the full refresh dropped a column that had no Dogsled label, another comment, or a third model's label.    |
| `move.needsFullRefresh`        | `true` for every move that isn't `ready`: in this version only a full refresh finishes a move, and it solves a conflict too.                                |
| `move.charactersUsed`          | Characters sent with the target model this run, in JavaScript string units.                                                                                 |
| `move.targetNullReason`        | `model_unavailable` or `dimensions_mismatch` when the column that takes the target model this run stopped taking vectors for that reason. Otherwise `null`. |
| `move.targetRowsRefused`       | Rows whose text the host refused one by one with the target model.                                                                                          |
| `move.targetRowsWithoutVector` | Rows with text that got a null vector because of `targetNullReason`. `0` when it is `null`.                                                                 |

When the phase is `ready`, the column holds only the target model: switch your record and
search to it, and give the target as `model` from the next run on.

## Search during a move

Until the move is `ready`, search COL with the model that the run's report gives as `model`.
That is the current model until the working column takes COL's place, and COL's new rows
have null vectors. After a `swapped` run, COL holds the target model, and its rows that the
move never reached have null vectors until a full refresh. Treat a column as moving when
your record says so, when COL is missing, or when a `<column>__next` column exists, and
don't search a working column.
