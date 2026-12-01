# Migrate a raw Ossie document

Apache Ossie (incubating) is an interchange format for semantic models. This guide shows
how to replace a raw Ossie document in a Dogsled project with the native source, model,
metric, and relationship files that Dogsled Core generates from it. For the supported
versions, every option, and the conversion limits, see
[Import and export Ossie semantic models](ossie-interchange.md).

Dogsled Core still reads a raw Ossie document that sits in a project folder, but only as
a compatibility path for existing projects. The direct reader accepts only Ossie
`0.2.0.dev0` documents, and it reads only DOGSLED extension version `1`. Don't use it to
author new work.

## Before you begin

You need a Dogsled project that contains a raw Ossie document, such as `sales.yml`, and
the `dogsled` command. The following steps run from the project folder.

## Convert the document

To replace the raw document with native files, follow these steps:

1. Import the document into a new directory that's outside the project:

   ```bash
   dogsled model ossie import sales.yml --out ../imported-sales --yaml
   ```

   The command writes the generated files to `../imported-sales`, which must not exist
   yet, and prints a report. The report has the fields `ok`, `ready`, `files`, and
   `diagnostics`. Conversion never merges into or overwrites an existing project.

1. Review the report. When `ready` is `false`, the files are editable drafts that are
   missing native settings, such as a connection or an exact column type. Each entry in
   `diagnostics` names the object and the remedy. Edit the generated files until every
   error is resolved.

1. Copy the generated files into the project, and delete the raw Ossie document.

1. Validate and compile the project, and then run the models:

   ```bash
   dogsled model validate
   dogsled model compile
   dogsled model run
   ```

   If the project has more than one integration, add `--integration HANDLE` to each
   command. Replace `HANDLE` with the name of an integration file.

> [!CAUTION]
> Don't keep the raw Ossie document and its converted native files in the same project.
> They describe the same objects.

## What's next

- [Import and export Ossie semantic models](ossie-interchange.md): the CLI options, the
  library API, the diagnostics, and what a conversion preserves.
- [Build models](../../../docs/guides/build-models.md): author and run native models.
