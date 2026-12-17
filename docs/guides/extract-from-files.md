# Extract from files

Dogsled reads rows from CSV, JSON Lines, and Parquet files, parses documents into text
chunks, and copies files of any kind without reading them. Files can come from a local
folder, Amazon S3, Google Cloud Storage, an SFTP server, or a private Vercel Blob object.

This guide covers the following tasks:

- [Read a folder of CSV files](#read-a-folder-of-csv-files), and then
  [read only new files](#read-only-new-files).
- [Parse documents](#parse-documents), such as PDF and Word files, into text chunks.
- [Copy files as they are](#copy-files-as-they-are) to a folder or a bucket.
- [Read from cloud storage](#read-from-cloud-storage) and SFTP servers.

[File limits and state size](#file-limits-and-state-size) describes the limits that
apply to file resources.

## Before you begin

Install Dogsled. The commands in this guide are written as `dogsled`. If you installed
Dogsled in a project folder, as [Get started](../getting-started.md) does, run them as
`npx dogsled`.

## Read a folder of CSV files

A file integration points at a folder. Each resource selects files in that folder with a
glob pattern.

To read two days of events from CSV files, follow these steps:

1. Create `data/events/2026-01-01.csv`:

   ```csv
   event_id,kind,amount
   1,signup,0
   2,purchase,40
   ```

1. Create `data/events/2026-01-02.csv`:

   ```csv
   event_id,kind,amount
   3,purchase,25
   4,refund,-25
   ```

1. Create `integrations/files.yml`:

   ```yaml
   spec_version: '1'
   type: integration
   name: files
   source_type: local
   connection:
     base_directory: data
   auth:
     type: none
   ```

1. Create `resources/files/events.yml`:

   ```yaml
   spec_version: '1'
   type: resource
   name: events
   integration: files
   source:
     path: events/*.csv
     format: csv
     options: { header: true }
     include_filename: true
   replication:
     method: incremental_append
     cursor: { field: last_modified }
   extract:
     table:
       primary_key: [event_id]
   output:
     event_id: { type: integer }
     kind: { type: string }
     amount: { type: number }
   ```

1. Extract and load both files, and query the result:

   ```bash
   dogsled extract run --integration files events --advance-state --quiet \
     | dogsled load run --dest duckdb --db-path files.duckdb
   dogsled query "SELECT event_id, kind, _file_path FROM events ORDER BY event_id" --db-path files.duckdb
   ```

   The output is similar to the following:

   ```text
   [loader] events: loaded 4 rows
   ...
   event_id	kind	_file_path
   1	signup	events/2026-01-01.csv
   2	purchase	events/2026-01-01.csv
   3	purchase	events/2026-01-02.csv
   4	refund	events/2026-01-02.csv
   ```

`include_filename: true` adds the `_file_path` and `_file_uri` columns.

## Read only new files

With `replication.method: incremental_append`, Dogsled records each file that it reads.
With `--advance-state`, the next run skips the files that haven't changed. The loader
appends each run's rows, so the rows from earlier files stay in the table.

To add a third day and load only that file, follow these steps:

1. Create `data/events/2026-01-03.csv`:

   ```csv
   event_id,kind,amount
   5,purchase,60
   ```

1. Extract and load the new file, and count the events:

   ```bash
   dogsled extract run --integration files events --advance-state --quiet \
     | dogsled load run --dest duckdb --db-path files.duckdb
   dogsled query "SELECT count(*) AS events FROM events" --db-path files.duckdb
   ```

   The output is similar to the following:

   ```text
   [loader] events: loaded 1 rows
   ...
   events
   5
   ```

An incremental run reads a file again when its modified time, ETag, or size changes,
whether `cursor.field` is `last_modified` or `etag`. For Google Cloud Storage, the
object generation identifies the file version. The run reads the changed file in
full and appends its rows again. To replace those rows, set
`extract.table.load_strategy: merge` and a `primary_key`.
`replication.method: full_refresh` reads matching files each run, up to the
[file limit](#file-limits-and-state-size).

## File formats and options

Set `source.format` to one of the following values:

| `format`  | Options                                                                     |
| --------- | --------------------------------------------------------------------------- |
| `csv`     | `options.header`, `options.delimiter` (1 to 4 bytes), `options.null_values` |
| `jsonl`   | None.                                                                       |
| `parquet` | None.                                                                       |

Dogsled reads a gzip-compressed CSV or JSON Lines file when the file name ends in `.gz`,
such as `events.csv.gz`.

`include_file_metadata: true` adds `_file_modified_at`, `_file_etag`, and `_file_size`,
as well as the two file name columns. `source.path` must be relative to the
integration's folder or bucket: Dogsled rejects absolute paths and paths that contain
`..`.

## Parse documents

Set `format: document` to parse documents instead of reading rows. Dogsled extracts the
text, splits it into chunks by token count, and records the files that it couldn't
parse.

To parse a Markdown handbook, follow these steps:

1. Create `data/docs/onboarding.md`:

   ```markdown
   # Onboarding checklist

   New support agents read the escalation policy first.

   ## Escalation

   Escalate refunds over 500 to the finance team within one business day.
   ```

1. Create `resources/files/handbook.yml`:

   ```yaml
   spec_version: '1'
   type: resource
   name: handbook
   integration: files
   source:
     path: docs/*.md
     format: document
     parse: { formats: [md] }
     chunk: { max_tokens: 50, overlap_tokens: 10 }
   replication:
     method: full_refresh
   output:
     document_id: { type: string }
   ```

1. Extract and load the document, and query its chunks:

   ```bash
   dogsled extract run --integration files handbook --quiet \
     | dogsled load run --dest duckdb --db-path files.duckdb
   dogsled query "SELECT chunk_index, token_count FROM handbook__chunks" --db-path files.duckdb
   ```

   The output is similar to the following:

   ```text
   [loader] handbook__documents: loaded 1 rows
   [loader] handbook__chunks: loaded 1 rows
   ...
   chunk_index	token_count
   0	33
   ```

A document resource produces four tables, where `NAME` is the resource name:

| Table                | Contents                                                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NAME__documents`    | One row per document, at its latest version: `document_id`, `source_uri`, `format`, full `text`, `content_hash`, `parser_version`.                                                                                 |
| `NAME__chunks`       | One row per chunk: `chunk_id`, `document_id`, `chunk_index`, `text`, `token_count`.                                                                                                                                |
| `NAME__parse_errors` | One row per file that Dogsled couldn't read or parse. With `parse.on_error: record`, the default, Dogsled marks the file as read. `skip` leaves it unmarked, so the next run tries it again. `fail` stops the run. |
| `NAME__acl`          | Permission evidence, such as who can read the file, when the source reports it and `permissions.capture` is on, which is the default. Dogsled records this evidence but doesn't enforce it.                        |

The built-in file sources don't report permissions, so the `__acl` table stays empty.

The following options control parsing and chunking:

- `parse.formats`: the formats to parse, from `pdf`, `docx`, `pptx`, `html`, `md`,
  `txt`, and `eml`. The default is all of them.
- `parse.max_file_size_mb`: the largest file to parse. The default is 100, and the
  maximum is 500.
- `parse.pdf.timeout_seconds`: the time limit for one PDF, from 1 to 300 seconds. The
  default is 30 seconds plus 1 second per MB of the file, up to 5 minutes.
- `parse.pdf.isolation`: how PDFs are parsed: `auto` (the default), `child` or `worker`. For
  more information, see [How a PDF is isolated](#how-a-pdf-is-isolated).
- `chunk.strategy`: `recursive` (the default) or `paragraph`. For more information, see
  [Chunk by paragraph](#chunk-by-paragraph).
- `chunk.max_tokens`: the largest chunk, in tokens. The default is 800.
- `chunk.overlap_tokens`: the number of tokens that a chunk repeats from the chunk
  before it. The default is 120, or 0 with `paragraph`.
- `chunk.tokenizer`: the tokenizer that counts tokens: `cl100k_base` (the default),
  `o200k_base`, or `p50k_base`.

To add a vector to each chunk, give the pipeline an `embed` block whose `streams` key is
the resource's name and whose field is `text`. For more information, see
[Embed in a project pipeline](embeddings-and-ai.md#embed-in-a-project-pipeline). A
document resource's own `embedding` block has no effect, and validation warns about it.

A document resource with `replication.method: full_refresh` parses every file again on
every run, and a pipeline that embeds it embeds every chunk again, which costs provider
calls each time. To process only new or changed files, use an incremental method.

An incremental run replaces the rows of each new or changed file in all four tables: the
loader deletes the file's earlier rows by `document_id`, and then writes the new ones. A
file that now has fewer chunks keeps no old chunks, and files that didn't change keep
their rows, including their `__acl` evidence. If Dogsled can't download the new version,
or the new version is larger than `parse.max_file_size_mb`, the file keeps its last good
rows and `__parse_errors` records the failure. A deleted file keeps its rows until a
`--full-refresh` run. Table destinations apply these rules, and file destinations write
each run's rows as new files.

An incremental run skips a file that didn't change, even when a `parse` or `chunk`
setting or the pipeline's `embed` block changed, or when a new Dogsled version parses
the format differently. To parse, chunk, and embed every file again, run one time with
`--full-refresh`.

### PDF text and limits

Dogsled reads PDF text with Mozilla's pdf.js, in a separate, locked-down process for each
file (see [How a PDF is isolated](#how-a-pdf-is-isolated)). Text comes page by page in the
order the page draws it, with spaces between words, a line break at the end of each line,
a blank line where the gap between lines is clearly larger than the page's usual line
spacing, and a blank line between pages. Most producers draw text in reading order. A page
drawn row by row across two columns comes out with the columns interleaved. A heading set
with wide letter spacing can come out with a space between its letters. Each PDF costs a
new Node.js process, about 70 MB and a few tens of milliseconds more than a worker thread.

Dogsled reads this text from a page:

- Text drawn on the page, including text in form XObjects and invisible text, such as
  the text layer of a scanned page that was run through OCR.
- Text typed into FreeText annotations, sticky-note comments, and the values of text
  and choice form fields, each as its own paragraph after the page's text.

It doesn't read document properties, such as the title, alternative text, link
comments, or images. Dogsled does no OCR, so a scanned PDF with no text layer loads with
empty text.

The parser API also reports where each page starts and the PDF's bookmarks, in the parsed
result's `metadata`. The text itself doesn't change.

- `pageOffsets` has one entry for each page. Entry `i` is the index, in UTF-16 units, where page
  `i + 1` starts in `text`. A page's text runs to the start of the next page, less the blank
  line between pages. A page with no text starts where the next page starts.
- `outline` lists the bookmarks that open a page, in document order, each as `title`, `page`
  (from 1) and `depth` (0 for the top level). `depth` counts the entries that are kept, so a
  skipped bookmark leaves no gap. It is left out when the PDF has no such bookmarks. Dogsled
  reads at most 2,000 bookmarks and 8 levels, keeps at most 500 entries, and skips a bookmark
  whose destination isn't a page of the file. The outline can be cut silently at 500
  entries, 2,000 bookmarks or depth 7, with nothing in the result to say so, so a contents
  list that ends early may still be incomplete. Reading the outline has its own budget of
  about 2 seconds: when it runs out, the result has no `outline`, and a late result is
  dropped. The budget cannot interrupt pdf.js while it builds the bookmark tree, which it does
  in one step, so a file with a very large outline is stopped by the limits above like any
  other heavy file and can fail the parse. Titles are trimmed, have no C0 or C1 control
  characters, no DEL and no U+2028 or U+2029, and have at most 200 UTF-16 units. They can
  still contain bidirectional-control and zero-width characters. They are untrusted text
  from the PDF: treat them as data and clean them for your own output.

Both fields are checked again by the parent before it returns them, so a child process or
worker that sends offsets out of order or past the text, a page count above the page limit, or
an outline outside these limits, fails the parse like any other malformed result.

Each file must stay within these limits. A file that passes one is stopped, and
`__parse_errors` records it as `file_too_large` with the limit in the message. The whole
file is rejected, not cut short, and the run goes on with the next file.

| Limit                                       | Value                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Pages                                       | 10,000                                                                                            |
| Extracted text                              | 8,388,608 characters                                                                              |
| Time                                        | 30 seconds plus 1 second per MB of the file, up to 5 minutes, or `parse.pdf.timeout_seconds`      |
| Memory for one file                         | A quarter of the container's or machine's memory, between 256 MB and 1,024 MB                     |
| File size                                   | `parse.max_file_size_mb`, and what fits in the memory for one file: about (memory − 100 MB) / 2.5 |
| PDFs parsed at the same time in one process | 1                                                                                                 |

The memory for one file is the resident memory of the process that parses it, including
Node.js itself (about 70 MB). Ordinary PDFs need about 256 MB. A file that stalls pdf.js
costs the full time limit even when it's small, so a batch of such files costs 30 seconds
each; set `parse.pdf.timeout_seconds` (1 to 300) to give each PDF less time.

Other PDFs go to `__parse_errors` as follows:

- `encrypted_input`: the file is encrypted.
- `corrupt_input`: the file isn't a PDF, pdf.js can't read its structure, or it is cut
  short, for example by an interrupted upload.
- `unsupported_format`: the file has no readable text. Either its text is in fonts that
  have no Unicode map, which would come out as control or private-use characters, or it
  needs a predefined CJK character map, which Dogsled doesn't ship.
- `partial_text`: the document loaded, but text in fonts that need a predefined CJK
  character map is missing from it, for example Japanese or Korean text in some macOS
  PDFs. The message names the map. The document and its chunks are in their tables too.

In a file that also has readable text, Dogsled drops only the unreadable runs of text. The parsed result then has a
`metadata.warnings` entry with the number of characters left out, for example "29 characters in
fonts with no Unicode map could not be read and were left out". It sits next to the warning
about a missing character map when both apply.

Known limit: Chinese, Japanese and Korean text in fonts that need predefined character
maps is not extracted. Such a file is reported as `partial_text` or `unsupported_format`
as described above.

#### How a PDF is isolated

On Linux and macOS, Dogsled starts a new Node.js child process for each PDF through
`/bin/sh`, which turns off core dumps, sets a kernel CPU-time limit (the file's time limit
plus 5 seconds) and then runs Node in the system's temporary folder. Node runs with its permission model on and no permissions, SQLite
turned off, an empty environment, and the parser program on its standard input, so no
extra file is needed next to Dogsled or a bundle that contains it. The bytes and the text
travel over a plain pipe as length-prefixed messages, and the result is a fixed binary
layout that Dogsled reads field by field. Dogsled kills the child at any limit, and the
CPU-time limit also stops a child if the application dies without killing it. The child
switches off signal listeners before pdf.js loads, so code inside it can't catch the
CPU-time signal.

The permission model blocks file system calls, child processes, worker threads, native
addons and the inspector. It doesn't cover everything: on every Node.js line it leaves
`node:sqlite` (which Dogsled turns off), the internal `process._kill`, and trace logging
open, and on Node.js 24 it doesn't cover the network. Before pdf.js loads, Dogsled replaces
these and other outward functions inside the child: `fetch`, WebSocket, the network,
DNS, file and process modules, process signals, heap snapshots and the internal bindings.
The network is blocked by Node.js itself from Node.js 25; on Node.js 24 these replacements
are the only network barrier. Use Node.js 25 or later for full network isolation. The
replacements are a second layer, not a sandbox: code that got past them inside the child
could still send signals to processes of the same user, and on Node.js 24 open network
connections.

Dogsled measures the child's memory by reading it from the operating system every 100
milliseconds. This is best effort: code that ran inside the child could allocate faster
than that. Where the memory can't be read, such as on Windows, Dogsled doesn't use a child,
and if three reads in a row fail during a parse, Dogsled stops the child and fails the file
with `parser_internal_error`.

When the application can't start a measured child, Dogsled parses PDFs one at a time in a
worker thread of its own process instead, with the same limits and replacements but
without the permission model. That happens on Windows, and when the application forbids
child processes, runs under Node's permission model without `--allow-child-process`, or
has no usable `node` executable. On Windows no child is started, so the worker's heap
limit, the time limit and the application's own lifetime bound each parse. Dogsled decides this when it parses the first PDF, tries
again a minute after a failed attempt, and logs a warning once when it uses a worker or
when the network isn't isolated. A file can't change this. If neither can start, each PDF
fails with `parser_internal_error`; Dogsled never parses a PDF in the application's own
thread. Set `parse.pdf.isolation` to `child` to refuse the worker, or to `worker` to use it.

An application that embeds Dogsled's parsers can set other limits and the isolation with
`createDefaultRegistry({ pdfLimits, pdfIsolation })`, where `pdfIsolation` is `auto`
(the default), `child` or `worker`. `pdfParser.isolation()` reports the mode in use. On a
host with 1 to 3 GB of memory, keep one PDF at a time and the memory for one file at 256 to
700 MB, `parse.max_file_size_mb` below a sixth of the memory, and a time limit of 30 to 60
seconds. Each parse runs `/bin/sh`, `node` and, on macOS, `/bin/ps`, which dependency
scanners may report.

### Hidden HTML content

The HTML parser, which also reads the HTML body of an email, drops the content of
clearly hidden containers. A container is an `article`, `aside`, `div`, `figure`,
`footer`, `header`, `main`, `nav`, `section`, or `span` element. It's hidden when it has
the `hidden` attribute, except `hidden="until-found"`, or an inline style that sets
`display: none` and no other `display`. One example is the hidden container around the
machine-readable data of an Inline XBRL report. Dogsled reads `.xhtml` files with the
same rules.

In every unclear case, the text stays. For example, an element keeps its text when its
tags aren't balanced, or when it holds a table, a form control, a comment, or a script.
So does an element with an inline style that uses quotes, brackets, or escapes. If the
hidden content is all of the text besides the title, Dogsled drops nothing. Dogsled also
drops nothing when a style sheet might show the content again: when the document links a
style sheet, or has a `<style>` element that mentions `display` or `hidden`, sets `all`,
imports another style sheet, or uses a backslash, `&`, or `<`.

Dogsled drops text that a script shows later, and no setting keeps it. This cleanup
doesn't protect against hidden instructions: text hidden in other ways still reaches the
chunks.

### Chunk by paragraph

`strategy: recursive` fills each chunk up to `max_tokens` and repeats `overlap_tokens`
from the previous chunk. `strategy: paragraph` makes smaller chunks that follow the
document's own paragraphs:

```yaml
chunk: { strategy: paragraph, min_tokens: 60, max_tokens: 800 }
```

The `paragraph` strategy follows these rules:

- Dogsled cuts the text at blank lines. It joins a paragraph shorter than `min_tokens`
  (default 60, or `max_tokens` when that's smaller) with the paragraphs after it until
  the chunk reaches `min_tokens`, but never past `max_tokens`. Joined paragraphs keep
  the blank lines between them.
- Dogsled cuts a paragraph longer than `max_tokens` the way that `recursive` cuts it.
  Only a single character that takes more tokens than `max_tokens` makes a longer chunk.
  PDF text has a blank line between pages and at paragraph gaps within a page, so
  `paragraph` cuts it at those breaks and then by size.
- A short last paragraph joins the chunk before it when both fit in `max_tokens`.
- Chunks don't overlap: `overlap_tokens` must be 0 or left out.

`min_tokens` is valid only with `paragraph`.

## Copy files as they are

Set `source.kind: copy` to copy files without reading them. Each new file arrives at the
destination with the same bytes, whatever it holds: CSV, gzip, Parquet, PDF, ZIP, or a
file with no content at all. The source can be a local folder, Amazon S3, Google Cloud
Storage, or an SFTP server. The destination must be a `local`, `s3`, or `gcs` file
destination. Validation also accepts a `dogsled_managed` destination, which Dogsled
Cloud turns into a concrete destination before it runs the project. Dogsled Core can't
run a `dogsled_managed` destination, and the loader refuses any destination that can't
write a file.

To copy the files in `data/incoming`, follow these steps:

1. Create a file to copy, `data/incoming/2026/report.csv`:

   ```csv
   a,b
   1,2
   ```

1. Create `resources/files/drops.yml`:

   ```yaml
   spec_version: '1'
   type: resource
   name: drops
   integration: files
   source:
     kind: copy
     path: incoming/**/*
   replication:
     method: incremental_append
     cursor: { field: last_modified, lookback_seconds: 3600 }
   limits:
     max_file_size_bytes: 1073741824
     max_files_per_run: 500
   ```

1. Run the copy with a destination, through `dogsled pipeline` or a `dogsled.yml`
   pipeline. For example, to copy the files to a local folder, run the following
   command:

   ```bash
   dogsled pipeline --integration files --resource drops --dest local --format jsonl \
     --output-dir copies --log-format pretty
   ```

   The output is similar to the following:

   ```text
   ...
   [INFO] Completed: files/drops (1 file(s), 8 bytes copied)
   ...
   ```

A copy reads no rows, so validation refuses a copy resource that sets `format`,
`compression`, `options`, `include_filename`, or `include_file_metadata`, or that
declares `output` columns. `replication` must be `incremental_append` with
`cursor.field: last_modified`.

The loader's `format` doesn't change a copy, though a file destination still needs one.
A file lands at `PREFIX/RESOURCE_NAME/PATH`, where `PATH` is the file's path
relative to the folder before the first wildcard. With `path: incoming/**/*`, the file
`incoming/2026/report.csv` becomes `PREFIX/drops/2026/report.csv`, so the example
writes `copies/drops/2026/report.csv`. A `stream_subfolder` on the destination adds a
folder after the resource name, as it does for rows.

The loader replaces a file that already exists at the destination. On a disk that
ignores case, such as a default macOS disk, names that differ only in case replace each
other, and so do names that differ only in the Unicode form of an accented letter.

The loader refuses a name that it can't write unchanged: one with a backslash, a control
character, or an empty, `.`, or `..` folder, or one that makes an S3 or Google Cloud
Storage key longer than 1,024 bytes. The run then fails and names the file. Dogsled
skips S3 and Google Cloud Storage folder placeholders, which are keys that end in `/`,
with a warning.

### How a copy chooses files

A run considers new and changed files, oldest first. On S3 and Google Cloud Storage,
a late file stays eligible until its timestamp is behind the saved cutoff. See
[Saved state of file resources](#saved-state-of-file-resources).

For Google Cloud Storage, Dogsled uses the time that an object was created. Its
modified time also changes when only its metadata changes, such as when its storage
class changes. A change to the source type, endpoint, bucket, host, port, base
directory, or `path` starts the copy over because a copy names each file by its path.
SFTP servers and local folders track each file version.

### Copy limits

A file larger than `max_file_size_bytes` (5 GiB unless you set it) fails the run and
names the file: a copy never skips a file without saying so. S3 takes at most 5 GiB in
one write, so `dogsled.yml` validation refuses a larger limit for an S3 destination. A
run copies at most `max_files_per_run` files (10,000 unless you set it), oldest first,
and the next run takes the rest. `--limit` caps the files in a run instead and saves no
state. A file that the source can't read, such as an S3 object in an archive storage
class, fails the run until you restore it or move it out of the folder.

### How a copy moves data

The extractor downloads each file, as stored, to a temporary file and sends a
[`FILE` message](../reference/protocol.md#the-file-message). It downloads up to eight
files at a time, or one at a time from SFTP, so `read_concurrency` still caps the reads
on the connection. It starts a new download only when the files waiting on disk, plus
the new file, fit in 1 GiB. When no file is waiting, it always takes the next one, so a
larger file still copies on its own. The loader writes up to eight files at a time and
deletes each temporary file after its write.

The extractor saves state only after the loader has written and deleted every file that
it sent, so a failed run copies the same files again. Its `STATE` line carries only the
run time and a record count of 0, and the extractor saves the rest of the state itself.

A copy needs a loader that reads the extractor's output through a pipe. Run it with
`dogsled pipeline`, or pipe `dogsled extract run` into `dogsled load run`. The extractor
refuses to write to a terminal or a file, including with `--output file`, and a run with
no loader reading its pipe waits until you stop it. Until the loader writes the first
file, the extractor warns once when the first file that it sent has waited 5 seconds, or
longer than that file takes to write at 8 MiB a second. To preview a copy, pipe it into a
loader that writes to a folder that you can delete. The `--full-refresh` flag reads every
file again, including files that an earlier run copied:

```bash
dogsled extract run --integration files drops --limit 5 --full-refresh \
  | dogsled load run --dest local --format jsonl --output-dir preview
```

A pipeline with a copy resource takes one destination, of type `local`, `s3`, or `gcs`.
Project validation refuses a `dogsled.yml` pipeline that lists more than one. A
`dogsled pipeline` run with `--destinations-json` fails when the copy starts, even with
one entry.

A copy sends no rows, so `PIPELINE_SUMMARY` shows 0 records. Read the `METRIC` line
instead. Every successful run reports the following counts, which are 0 when they don't
apply:

- `files_listed`: every key that the listing returned, including folder placeholders.
- `files_already_copied`: files that an earlier run copied, which the saved state skips.
- `files_selected`: files that the run chose to copy, oldest first, at most
  `max_files_per_run`.
- `files_deferred`: files still to copy that the cap leaves for a later run.
- `files_processed` and `bytes_downloaded`: the files and bytes that the run copied.
- `files_changed_at_source`: files that the run skipped because they changed at the
  source after the listing.
- `files_skipped`: `files_listed` minus `files_processed`. It mixes files copied before,
  files left for a later run, files that changed at the source, and folder placeholders,
  so read the other counts to tell them apart.

### How a copy checks each file

Each download reads the version of the file that the listing named:

- **S3:** the extractor sends `If-Match` with the ETag exactly as the listing gave it. This
  needs no permission beyond `s3:GetObject`.
- **Google Cloud Storage:** the extractor reads the listed generation.
- **SFTP:** the extractor checks that the file has the listed size and modified time when
  it opens the file and after it reads the last byte. A server whose `FSTAT` gives no
  size or modified time, or refuses `FSTAT`, can't say which version the extractor read.
  The extractor then reads the file unpinned, checks its size only, and logs a warning
  once per run.
- **Local folder:** the extractor checks the file's size and modified time before and
  after it copies the file.

When the source has another version of a file, or no longer has it, the extractor skips
the file with a warning and copies the rest. The run doesn't mark the file copied, so
the next run lists it again and copies the version that it finds then. If the saved
cutoff moves past a skipped file, the file keeps a retry token, as a file that a run
couldn't read does. A file that is still being written when a run reads it is skipped
the same way. Only a missing object counts as a change. A missing bucket, or any other
error, fails the run.

When every file that a run chose to copy changed at the source, the run copies nothing
and fails, because pins that never match more likely mean a source that Dogsled can't pin
than files that all changed at once. The warnings name each file and the reason. A run
in which only some files changed copies the rest and succeeds.

Before the extractor sends a file to the loader, it compares the downloaded bytes with
the listing. The size must equal the listed size, and when the source gives a checksum
for the version that the extractor read, the checksum of the bytes must match it. The S3
and Google Cloud Storage client libraries also check a stored checksum while they
download. When any of these checks fails, the extractor downloads the file again, up to
three downloads in all. If the third download fails too, the run fails before it sends
the file and saves no state.

The `check` field of the [copy report](#the-copy-report) says what the extractor
compared:

| Value      | What the extractor compared                                                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checksum` | A checksum that the source stores for the object: an S3 full-object checksum (CRC-64/NVME, CRC-32, CRC-32C, SHA-1, or SHA-256), or the MD5 of a Google Cloud Storage object, or its CRC-32C when it has no MD5. |
| `md5`      | The MD5 of the bytes with an S3 ETag that is an MD5, as described after this table.                                                                                                                             |
| `size`     | Only the size, because the source keeps no checksum that Dogsled can compare.                                                                                                                                   |
| `none`     | Nothing, because the listing gave no size and the source gave no checksum.                                                                                                                                      |

A file that is _size checked_ is the version that the listing named, with the number of
bytes that the listing gave, but Dogsled can't show that each byte matches the source.
Files from SFTP, including an SFTP server that can't pin, and local folders are size
checked. So are S3 multipart objects without a
full-object checksum, because S3 keeps a _composite_ checksum for them, which is a
checksum of the checksums of the parts.

An S3 ETag is the MD5 of the object's bytes only for some objects, so Dogsled reads an
ETag as an MD5 only when all of the following are true:

- The ETag is 32 hexadecimal digits. A multipart upload's ETag ends in `-` and the
  number of parts.
- S3 doesn't store the object with SSE-KMS, DSSE-KMS, or SSE-C encryption, which give
  an ETag that isn't the MD5. Objects that are unencrypted or use SSE-S3 qualify.
- The bucket is a general purpose bucket. A directory bucket, whose name ends in
  `--x-s3`, sets ETags that aren't the MD5.
- The integration sets no `endpoint`. Other S3-compatible stores set their own ETags.

When S3 also stores a full-object checksum, the extractor compares that instead.

### The copy report

Each successful copy run writes a report with one line of JSON for each file that it
chose to copy. The report is at `STATE_DIR/copy-reports/INTEGRATION/RESOURCE.ndjson`,
where `STATE_DIR` is the extractor's `state_dir`, `.extractor` unless you set it. The
`METRIC` line names the file as `copy_report`, a path relative to the folder that the
extractor runs in, and `runProjectPipeline` returns the same path as
`metrics.resources.RESOURCE.copyReport`. A run removes the previous report when it
starts, so a run that fails leaves no report. A `--limit` preview saves no state, so it
writes no report, names none on its `METRIC` line, and leaves the last report in place.

A line is similar to the following:

```json
{
  "source_key": "incoming/2026/report.csv",
  "relative_key": "2026/report.csv",
  "size": 20,
  "source_version": "etag:9b2cf535f27731c974343645a3985328",
  "check": "md5",
  "source_checksum": "md5:myz1NfJ3Mcl0NDZFo5hTKA==",
  "destination_checksum": "sha256:n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=",
  "status": "copied",
  "reason": null
}
```

Each line has the following fields:

| Field                  | Description                                                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source_key`           | The file's key in the source, without a bucket, scheme, or host.                                                                                                                              |
| `relative_key`         | The file's key below the resource's folder at the destination.                                                                                                                                |
| `size`                 | The bytes copied, or the listed size of a skipped file.                                                                                                                                       |
| `source_version`       | The version that the extractor read: `etag:ETAG` on S3, with the ETag as S3 listed it, `generation:NUMBER` on Google Cloud Storage, and `size:BYTES,modified:TIME` on SFTP and local folders. |
| `check`                | How the extractor checked the file, as described in [How a copy checks each file](#how-a-copy-checks-each-file), or `null` for a skipped file.                                                |
| `source_checksum`      | `ALGORITHM:BASE64`, the checksum that the extractor compared, or `null`.                                                                                                                      |
| `destination_checksum` | `ALGORITHM:BASE64`, the checksum that the destination computed when it stored the file: `sha256` from S3 or `crc32c` from Google Cloud Storage. Otherwise `null`.                             |
| `status`               | `copied`, or `skipped_changed_at_source` for a file that changed at the source after the listing.                                                                                             |
| `reason`               | Why the extractor skipped the file, or `null`.                                                                                                                                                |

Checksums are base64, as S3 and Google Cloud Storage show them, and a CRC is in
big-endian byte order. The loader logs the checksum that the destination computed for
each file, and `dogsled pipeline` writes it into the report after the run. A `local`
destination, or `dogsled extract run` piped into `dogsled load run`, leaves
`destination_checksum` as `null`. If the pipeline can't write the checksums into the
report, it logs a warning and leaves the report as the extractor wrote it; the run's
result doesn't change.

The lines are sorted by `source_key`, and they hold no time other than the source's
own, so the same run gives the same report. A report holds at most 10,000 lines, the
first by `source_key`; the `METRIC` line counts the rest as `copy_report_omitted`. The
report names no bucket, host, credential, or signed URL.

S3 and Google Cloud Storage objects keep their bytes but not their own metadata, such as
content type. Google Cloud Storage objects stored with `Content-Encoding: gzip` are
copied still compressed.

### Object metadata

An `s3` or `gcs` destination can tag every file that a copy writes. Add
`object_metadata` to the destination in `dogsled.yml`:

```yaml
destinations:
  archive:
    type: s3
    bucket: example-bucket
    prefix: raw/
    format: parquet
    object_metadata:
      team: data
      cost-center: '4021'
```

The loader stores these entries on each copied object, plus two entries of its own that
say where the file came from:

| Key                       | Value                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `dogsled-source`          | The file's key in the source, with no bucket, scheme, or host. Left out when it doesn't fit, as described later in this section. |
| `dogsled-source-modified` | The time that the source says the file changed, as an ISO 8601 date-time. Left out when the source gives no time.                |

The loader adds those two entries only when the destination sets `object_metadata`.
With no `object_metadata`, or an empty map, a copied file gets no metadata at all, so
nothing about its source goes with it, such as the names of its parent folders.

Keys use lowercase letters, digits, and dashes. Values are text and can't be empty. The
loader stores each value percent-encoded, because S3 keeps only US-ASCII. To decode a
value, use `decodeURIComponent`.

S3 allows 2,048 bytes of metadata on one object, and Dogsled applies the same limit to
Google Cloud Storage, so a resource works on both. Each value counts as encoded. S3
doesn't say whether it counts the `x-amz-meta-` prefix of each key, so each key counts
11 more bytes. Project validation refuses `object_metadata` that leaves no room for the
two keys that a copy adds and a 24-character time. A source key can be 1,024 bytes long,
so Dogsled sets no room aside for it. When a file's key doesn't fit in the limit, the
loader leaves `dogsled-source` off and continues the copy. It logs a warning that names
the first such file in each stream, and a final warning that counts the rest.

A file at an existing key replaces the earlier copy and its metadata. A `local`
destination keeps no metadata, so it takes no `object_metadata`, and a write that isn't
a copy carries none.

Values are literal text. Dogsled writes a value that starts with `$`, or holds
`${{ env.NAME }}`, as it is, and never reads it as an environment variable reference. A
value therefore needs no `auth_env_vars` entry, and no environment value can reach an
object's metadata through it. To record a run ID or a pipeline name, write it in the
value itself. On the command line, pass `--object-metadata '{"team":"data"}'` to
`dogsled load run`.

## Read from cloud storage

The resource files stay the same for every storage service. Only the integration
changes. Credentials come from environment variables that you name in the integration,
or from the provider's default credentials: `default_chain` for S3 and `adc` for Google
Cloud Storage.

### Amazon S3

For Amazon S3, or an S3-compatible store with `endpoint` and `force_path_style`, create
an integration like the following:

```yaml
spec_version: '1'
auth_env_vars: [AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY]
type: integration
name: landing
source_type: s3
connection:
  bucket: my-landing-bucket
  region: us-east-1
auth:
  type: static_env # required for custom endpoints; default_chain requires no endpoint
  access_key_id_env: AWS_ACCESS_KEY_ID
  secret_access_key_env: AWS_SECRET_ACCESS_KEY
```

### Google Cloud Storage

For Google Cloud Storage, `auth.type` is `adc` (Application Default Credentials),
`service_account_json` with `credentials_json_env`, or `service_account_path` with
`credentials_path_env`:

```yaml
spec_version: '1'
type: integration
name: landing
source_type: gcs
connection:
  bucket: my-landing-bucket
auth:
  type: adc
```

### SFTP

SFTP needs the optional `ssh2` package. Install it in the same project as Dogsled, or
globally if you installed Dogsled globally:

```bash
npm install 'ssh2@^1.17.0'
```

An SFTP integration uses `password` or `private_key` authentication.
`connection.host_keys` is required: it pins the server's host keys, in order of
preference, and the client offers only those key types during the handshake. A server
that also has other key types still connects with the pinned one. Each pin names its
`algorithm` (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`,
`ecdsa-sha2-nistp521`, or `ssh-rsa`) and either the OpenSSH `fingerprint`
(`SHA256:...`), the base64 `public_key`, or both. You can pin up to four keys, for
example the old and new key during a key rotation.

The following integration reads from an SFTP server with a private key:

```yaml
spec_version: '1'
auth_env_vars: [SFTP_PRIVATE_KEY]
type: integration
name: partner_drop
source_type: sftp
connection:
  host: sftp.example.com
  username: dogsled
  base_directory: /outgoing
  host_keys:
    - algorithm: ssh-ed25519
      public_key: AAAAC3NzaC1lZDI1NTE5AAAAIEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl9g
  read_concurrency: 4
auth:
  type: private_key
  private_key_env: SFTP_PRIVATE_KEY
```

`private_key` authentication takes exactly one of `private_key_env`, an environment
variable that holds the OpenSSH private key text, or `private_key_path_env`, an
environment variable that holds the path to the key file. For an encrypted key, add
`passphrase_env`.

Get the host key values from the server operator, or run `ssh-keyscan -t ed25519 HOST`,
where `HOST` is the server's host name, and `ssh-keygen -lf` for the fingerprint. In
each line of `ssh-keyscan` output, the second and third fields are the `algorithm` and
the `public_key`. Confirm the values through a separate, trusted channel before you pin
them.

A resource `path` without a glob can name one file, such as `exports/orders.csv`, or a
folder, which Dogsled walks. A path that doesn't exist fails with `SFTP_PATH_NOT_FOUND`.

When it walks a folder, the listing reads only regular files inside `base_directory`: it
skips symbolic links and special files. Dogsled refuses a download that resolves outside
`base_directory`. `read_concurrency` (1 to 16, default 4) caps the read requests in
flight on the connection. Raise it only when the server can handle more.

A stalled server fails the run after 60 seconds without progress, and a dropped
connection fails the run instead of skipping the remaining files. Connection failures
carry a stable `code`, such as `SFTP_HOST_KEY_MISMATCH`, `SFTP_HOST_KEY_TYPE_UNAVAILABLE`,
`SFTP_AUTH_FAILED`, `SFTP_TIMEOUT`, or `SFTP_CONNECTION_LOST`.

Library hosts can import the full list of codes as `SFTP_ERROR_CODES` from
`@bobsled-inc/dogsled/sftp`. That subpath also exports `SftpFileStorageClient`, which
needs `ssh2`. To pin a download, pass `expected: { size, mtimeSeconds }`: a file that no
longer matches fails with `SFTP_FILE_CHANGED`. To resume a download after a retryable
failure, pass the same `progress` object and target again.

### Vercel Blob

A private Vercel Blob object uses `source_type: vercel_blob` with `connection.blob_ref`
and `auth: { type: signed_url_env, url_env, origin_env }`. Each resource reads one
object. For a complete example, see
[Extract a private CSV file from Vercel Blob](../../packages/extractor/docs/private-vercel-blob-csv.md).

## File limits and state size

Each run of a file resource reads at most 10,000 files. A resource that reads rows skips
files larger than 5 GiB with a warning. To change these limits, set
`limits.max_files_per_run` and `limits.max_file_size_bytes` on the resource. A document
resource uses `parse.max_file_size_mb` as its size limit instead, and records each
larger file in `__parse_errors`. A copy fails the run instead of skipping a file. For
more information, see [Copy limits](#copy-limits).

For a resource that reads rows or documents, a run lists the whole path and then
tries unread files oldest first. The file limit counts attempted reads, including
failed downloads. If more files are eligible, the run reads up to the limit and
logs a warning. A later run continues with the rest once enough files can be read.

A `full_refresh` resource reads the same oldest files each time if it reaches the cap,
and it logs a warning. A one-time full refresh of an incremental resource also stops
at the limit, so the table holds only those files until later runs add the rest.
To read every file in one run, raise `limits.max_files_per_run` or narrow `source.path`.

A staged run of a resource that reads rows or documents also stops before a file
that would likely bring free disk below the run's reserve. It reads at least one
file, logs a warning, and leaves the rest for the next run, as the file limit does.
A run that replaces the table doesn't stop early: a full refresh, or a `full_refresh`
load strategy. The first file, or a file that grows much more than the files before it,
can still fill the disk. For more information, see [Load data](load-data.md).

A run reports every file listed above the size limit. A document resource with
`parse.on_error: fail` stops at the first one.

### Saved state of file resources

An incremental file resource, whether it reads rows, documents or copies files, saves
which files it has read, so the next run reads only new and changed files. A file has
changed when its version has: its GCS generation, or else its ETag, modified time and
size. A GCS storage class change keeps the generation, so it is not read again.

Each file a run reads keeps a token: the first 8 bytes of the SHA-256 of its key, a
zero byte and its version, as 11 base64url characters. The version is the generation,
or `<etag>|<modified time>|<size>`. A run reads new files oldest first, by time and
then by key, so a run that stops at `max_files_per_run` leaves only newer files.

**Exact tracking.** Structured and document resources track each file version
by default, so a newly listed file is eligible regardless of its timestamp.
SFTP and local folders use exact tracking for every file resource. State grows
by 11 bytes for each read file still listed in `source.path`, and the run warns
when the count passes `limits.max_tracked_files` (50,000 by default). A deleted
file's token drops out when the next run lists the path. If the file reappears
after that, it is read again.

**Time-based compaction on S3 and GCS.** Copy resources use compaction by default.
Structured and document resources enable it with `replication.cursor.compact_state: true`.
When the number of read tokens passes `limits.max_tracked_files`, a settled point
stores a timestamp and key to summarize earlier files. When it advances, it stops at
least `replication.cursor.lookback_seconds` (1 hour by default) behind the run's start.
The tracker keeps enough tokens to identify newer read files, as well as retry
tokens for unread files the cutoff passes. If the retry budget fills, other
unread files hold the cutoff back. Recent files and unread backlogs can keep
state above the target.

A file that appears behind an existing settled point can be missed. S3 dates a
multipart upload from its start, and S3 replication keeps the source object's
creation time. The run warns when the count before the cutoff increases. Deleting
files before that cutoff can hide the increase. Raising `limits.max_tracked_files`
or increasing the lookback slows future compaction. Use `--full-refresh` to
replay matching files and rebuild state. The file cap still applies. For a
structured or document resource, turning off compaction also replays previously
summarized files while keeping the explicit tokens.

The HTTP state backend limits the whole state document to 8 MiB. A save over
that limit fails before replacing the previous state. Large exact-tracking paths
can use a file state backend or move processed files out of the listed path.

**Files that fail.** A file that fails to download, a document that fails to parse
with `parse.on_error: skip`, and a file over the size limit wait to be tried again on
each run, and are read once they can be. A file listed over the size limit is
skipped without a download and does not count toward `max_files_per_run`.
The other failures count on each run, and enough old failures can hold back
newer files. A copy fails the run on such a file instead.

**Changes.** A `full_refresh` resource reads every file on each run, so it saves no
state per file. A one-off `--full-refresh` reads files oldest first up to the limit
and saves the state anew. A change to the source type, endpoint, bucket, host, port
or base directory starts the state over. When the `source.path` of a resource that
reads rows changes, it reads the files the new path adds and keeps the rest; a copy
starts over. For a compacted GCS path, the extractor can reread old files when
it cannot determine which ones matched the previous glob.
If a wider path needs more retry tokens than `limits.max_tracked_files`, the run
fails without replacing its bookmark. Raise the budget or turn off compaction
before retrying the path change.

The first run uses earlier state as written. A file missing from a per-file map
is unread. Legacy S3 and GCS copy state still uses its watermark and lookback
for that run. The new state carries
`file_state: 2`, which earlier releases refuse, so a run on an earlier release fails
instead of reading every file again.

| Field           | Meaning                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------- |
| `file_state`    | `2`                                                                                                           |
| `scope`         | The source type, endpoint, bucket, host, port and base directory; a copy adds `path`                          |
| `path`          | The `source.path` the state was saved for                                                                     |
| `settled`       | `[time, key]` when time-based compaction runs                                                                 |
| `settled_count` | Files listed before `settled` at the last run                                                                 |
| `seen`          | Tokens of read files still listed at or after `settled`, or all read files still listed if there is no cutoff |
| `retry`         | Tokens of unread files listed before `settled`                                                                |

## What's next

- [Load data](load-data.md): load files into PostgreSQL, Snowflake, BigQuery, or another
  destination.
- [Embeddings and AI providers](embeddings-and-ai.md): add a vector to each document
  chunk.
- [Run pipelines](run-pipelines.md): run file extractions and copies from `dogsled.yml`.
- [Run in production](run-in-production.md): schedule incremental runs and keep their
  state.
