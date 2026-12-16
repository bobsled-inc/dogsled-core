# Migrate to pipeline manifest version 8

This page is for developers of applications that read the `dogsled.pipeline.dag` manifest
that `@bobsled-inc/dogsled` generates. It describes the change from version 7 to version 8
and what, if anything, your application needs to change.

## What changed

`generateProjectManifest()` now writes `version: 8`. Version 8 is version 7 plus three
optional fields. Nothing else in the manifest changes: the command contract, the task
graph, the node commands, and the schedule fields are the same.

| Where                                | Field         | Meaning                                                                                                                                                        |
| ------------------------------------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extract pipeline                     | `pack_size`   | The authored `pack_size`, an integer from 1 to 100. A pipeline that doesn't set it has no field.                                                               |
| Extract pipeline `resource_metadata` | `folder`      | The folder of the resource file below `resources/<source>/`, separated by `/`. A resource at the top of that folder, or without a project file, has none.      |
| Models pipeline                      | `start_after` | The names of the pipelines whose completed runs start this one, sorted and without duplicates. The pipeline has `trigger: "manual"` and the `manual` schedule. |

A manifest that doesn't use `pack_size`, `start_after` or resource folders has the same
content as before, apart from `version`, and from `folder` on resources that sit in a
folder of `resources/<source>/`.

## Upgrade order

Every manifest the new version writes carries `version: 8`, and a reader that only knows
version 7 rejects it. Upgrade the applications that **read** manifests first, and the
applications that **generate** them afterwards. Manifests stored under version 7 keep
parsing.

## What your application needs to change

- **If you only read manifests with `parsePipelineManifest()` or
  `safeParsePipelineManifest()`**, update `@bobsled-inc/dogsled`. Both functions accept
  versions 7 and 8. A version 7 manifest that carries a version 8 field is rejected.
- **If you check `version` yourself**, accept 7 and 8. `PIPELINE_MANIFEST_COMPAT_VERSIONS`
  lists them, and `ValidatedDogsledPipelineManifestV7` and `ValidatedDogsledPipelineManifestV8`
  are the two shapes.
- **If you compare a stored manifest with a fresh one**, expect a one-time difference in
  `version`, and in `folder` for resources that sit in a folder.
- **If you ignore the new fields**, you need no other change. A pipeline with `start_after`
  looks like any manual pipeline, so a reader that doesn't know the field creates no
  schedule for it.

Dogsled Core records `start_after`; it doesn't start a pipeline when the pipelines it
follows finish. That is up to the application that runs the manifest. A host that
compiles a models pipeline together with only some of the extract pipelines it follows
gets an error, because the manifest would start the models early. Compile all of them,
or none.

## Authoring

In `dogsled.yml`, an extract pipeline can set `pack_size`. A `type: models` pipeline can set
`start_after`, a list of pipeline names or `'*'` for every enabled extract pipeline that has
a schedule, in place of `schedule`. Setting both a cadence and `start_after` is an error. See
[Project files](../reference/project-files.md).
