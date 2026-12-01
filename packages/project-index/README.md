# @bobsled-inc/project-index

The `@bobsled-inc/project-index` package finds the files of a Dogsled project by their
type. Dogsled scans a project once, reads the top-level `type` of each YAML file and
the front matter `type` of each Markdown file, and hands every file to the loader for
its type. This page describes the package for contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own, so applications import it from `@bobsled-inc/dogsled/project-index`.

## Where it fits

Because the index goes by type, project files can live in any folder layout:

```text
datagolf/
  integration.yml        # type: integration
  players/
    raw_players.yml      # type: source
    players.yml          # type: model
    player_count.yml     # type: metric
  skills/
    player-lookup.md     # front matter type: skill
shared/
  dogsled.yml              # type: pipeline_config
```

A YAML definition with an explicit type can live in any folder, and folder names
don't create semantic names or namespaces. Untyped YAML takes the kind of the nearest
folder with an exact conventional name. The root `dogsled.yml` and `dogsled.yaml`
files are legacy pipeline configs that can omit `type`, but nested pipeline fragments
must declare `type: pipeline_config`. A project can have no pipeline config or several
fragments. Dogsled merges their `pipelines` and `destinations` by name; each other
top-level section has one owner. The root `model-spec.yml`, `extractor.yml`, and
`extract-intents.yml` files keep their legacy conventions. `AGENTS.md` is a guide in
any folder, and `skills/<name>/SKILL.md` is the conventional Project Skill path. Other
Markdown files declare `type: guide` or `type: skill` in front matter.

## Types

The following table lists the types that the index recognizes:

| Type                                                                                                                                                         | Format   | Notes                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `pipeline_config`                                                                                                                                            | YAML     | Zero or more fragments. Root `dogsled.yml` and `dogsled.yaml` can omit `type`; nested fragments declare it.                 |
| `model_spec_config`, `extractor_config`, `extract-intents`                                                                                                   | YAML     | One file of each per project.                                                                                               |
| `integration`                                                                                                                                                | YAML     | Warehouse and file storage integrations use `spec_version: '1'`. API integrations use `'2'`, or `'1'` with one `transport`. |
| `source`                                                                                                                                                     | YAML     | A model source at `spec_version: '0.2'`; an API integration at `spec_version: '2'`.                                         |
| `model`, `seed`, `metric`, `relationship`, `entity_relationship`, `vq`                                                                                       | YAML     | Model Spec objects.                                                                                                         |
| `ontology`, `ontology_mapping`                                                                                                                               | YAML     | Model Spec ontology files at `spec_version: '0.2'`.                                                                         |
| `interchange`                                                                                                                                                | YAML     | An Apache Ossie (incubating) interchange file at `spec_version: '1'`.                                                       |
| `resource`, `action`, `sync`, `target`                                                                                                                       | YAML     | Extraction and activation objects.                                                                                          |
| `resolution`, `relationship_ontology`, `mention_extraction`, `relationship_extraction`, `agent_task_profile`, `survivorship`, `truthset`, `object`, `policy` | YAML     | Entity graph specs.                                                                                                         |
| `agent`                                                                                                                                                      | YAML     | Recognized for host applications; Dogsled loads nothing from it.                                                            |
| `data_product`                                                                                                                                               | YAML     | Recognized for host applications; Dogsled loads nothing from it.                                                            |
| `skill`, `guide`                                                                                                                                             | Markdown | A Project Skill or guide, declared in front matter or inferred at a conventional path.                                      |

The root `AGENTS.md` applies to the whole project. Nested `AGENTS.md` guides add
context for the assets in their folder and its subfolders.

## Usage

The following example scans a project, checks it, and prints each model:

```ts
import { assertValidProjectIndex, entriesOfKind, scanProject } from '@bobsled-inc/project-index';

const index = scanProject('/path/to/project');
assertValidProjectIndex(index);
for (const entry of entriesOfKind(index, 'model')) {
  console.log(entry.path, entry.document);
}
```

`scanProject` is synchronous. `indexProjectFiles(files)` builds the same index from
`{ path, content }` pairs held in memory, and `classifyProjectFile(file)` classifies
one file.

## Limits and safety

A scan skips hidden entries and `node_modules`. It reports symbolic links instead of
following them, except root-level Markdown links, such as a `CLAUDE.md` alias of
`AGENTS.md`, which it skips. It reports and skips a folder nested deeper than 32
levels, and it reports a YAML, JSON, or Markdown file larger than 1 MiB. The scan stops
at 250,000 entries, at 10,000 YAML, JSON, and Markdown files, or at 64 MiB of those
files in total.

The index reports malformed YAML, unknown types, ambiguous `type: source` files, and
duplicate project-wide configurations, each with its path. `assertValidProjectIndex`
throws one validation error that lists the blocking issues. Ambiguous sources and
duplicate configurations always block. Malformed YAML and unknown types block only in
a file that declares a type Dogsled loads or that sits in a conventional or configured
folder.

The index recognizes Apache Ossie (incubating) documents by their content, in YAML or
JSON files. They have the index kind `ossie` and no authored `type` marker. This
classification doesn't validate or translate a document; to use one, import it into
native files. The model loader still reads Ossie documents directly for compatibility.
JSON files without Ossie cues stay unrecognized.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/project-index build
pnpm --filter @bobsled-inc/project-index typecheck
pnpm --filter @bobsled-inc/project-index test:unit
```

## Related documentation

- [Project files](../../docs/reference/project-files.md): every file and its fields.
- [Project guide and skills](../../docs/guides/project-skills.md): `AGENTS.md` and
  Project Skills.
