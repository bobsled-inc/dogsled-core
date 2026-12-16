# Migrate to pipeline manifest version 8

This page is for developers of applications that read the `dogsled.pipeline.dag` manifest
that `@bobsled-inc/dogsled` generates. It describes the change from version 7 to version 8
and what, if anything, your application needs to change.

## What changed

`generateProjectManifest()` writes `version: 8` when a pipeline sets `pack_size` or
`start_after`, and `version: 7` otherwise. Version 8 is version 7 plus three optional fields. Nothing else in the manifest changes: the command contract, the task
graph, the node commands, and the schedule fields are the same.

| Where                                | Field         | Meaning                                                                                                                                                                                         |
| ------------------------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extract pipeline                     | `pack_size`   | The authored `pack_size`, an integer from 1 to 100. A pipeline that doesn't set it has no field.                                                                                                |
| Extract pipeline `resource_metadata` | `folder`      | The folder of the resource file below `resources/<source>/`, separated by `/`. Written only in a version 8 manifest. A resource at the top of that folder, or without a project file, has none. |
| Models pipeline                      | `start_after` | The names of the pipelines whose completed runs start this one, sorted and without duplicates. The pipeline has `trigger: "manual"` and the `manual` schedule.                                  |

A manifest that doesn't use `pack_size` or `start_after` is byte-for-byte the manifest as
before, still at version 7, even when its resources sit in subfolders. Folders are only
written into a version 8 manifest, so moving to the new release never changes the version
of a Project that hasn't opted in.

## Upgrade order

A Project that uses `pack_size` or `start_after` compiles to version 8, and a reader that only knows version 7 rejects it. Other Projects keep
compiling to version 7. Upgrade the applications that **read** manifests first, and the
applications that **generate** them afterwards. Manifests stored under version 7 keep
parsing.

## What your application needs to change

- **If you only read manifests with `parsePipelineManifest()` or
  `safeParsePipelineManifest()`**, update `@bobsled-inc/dogsled`. Both functions accept
  versions 7 and 8. A version 7 manifest that carries a version 8 field is rejected.
- **If you check `version` yourself**, accept 7 and 8. `PIPELINE_MANIFEST_COMPAT_VERSIONS`
  lists them, and `ValidatedDogsledPipelineManifestV7` and `ValidatedDogsledPipelineManifestV8`
  are the two shapes.
- **If you compare a stored manifest with a fresh one**, expect a difference only for a
  Project that now uses a version 8 field.
- **If you ignore the new fields**, you need no other change. A pipeline with `start_after`
  looks like any manual pipeline, so a reader that doesn't know the field creates no
  schedule for it.

Dogsled Core records `start_after`; it doesn't start a pipeline when the pipelines it
follows finish. That is up to the application that runs the manifest. A host that leaves
out an extract pipeline listed in `start_after` while the manifest keeps another listed
pipeline, extract or models, gets an error, because the manifest would start the models
early. Compile all of them, or none. Only when the manifest keeps none of the listed
pipelines does it drop the extract names, and then your host must start that models
pipeline after those extract pipelines finish.

## Authoring

In `dogsled.yml`, an extract pipeline can set `pack_size`. A `type: models` pipeline can set
`start_after`, a list of pipeline names or `'*'` for every enabled extract pipeline that has
a schedule, in place of `schedule`. Setting both a cadence and `start_after` is an error. See
[Project files](../reference/project-files.md).
