# @bobsled-inc/skills

The `@bobsled-inc/skills` package holds Dogsled's skill content and the code that
loads it. It contains two separate Skill concepts:

- **Built-in Skills** are Dogsled authoring guidance that ships from this
  repository's `.agents/skills/` folder.
- **Project Skills** are guidance that one Dogsled project owns, written in that
  project's `skills/` folder.

The two have separate schemas, source folders, and manifests. The package also owns
the parser for a project's optional root `AGENTS.md`, the Project guide. This page
describes the package for contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own. Applications use Project Skills through `@bobsled-inc/dogsled/project-skills`.

## Where it fits

The `dogsled skill` commands and `@bobsled-inc/dogsled/project-skills` read a
project's Project Skills and Project guide through the `/project` subpath. Dogsled
agent hosts read the Built-in Skills manifest from the package root. The plugin build
publishes the Built-in Skills to Claude Code and Codex.

## Built-in Skills

The package publishes the action-oriented authoring skills in
`.agents/skills/<name>/SKILL.md`, plus the three catalogs (`integration-kinds`,
`pipeline-kinds`, and `resource-kinds`) that a host agent uses when it writes
Dogsled and Model Spec YAML.

The package follows the same build-time pattern as
`@bobsled-inc/integrations/catalog`. The `scripts/build-manifest.ts` script reads the
source skills, resolves includes, and writes a typed constant to
`src/generated-data.ts`, which the build bundles into the JavaScript output. The
package root and the `/dogsled` subpath read no files at run time.

The `generate:manifest` command also runs `scripts/build-plugins.ts`, which writes
the installable Claude Code and Codex plugin in `plugins/dogsled-core/` and the
marketplace catalogs at the repository root, `.claude-plugin/marketplace.json` and
`.agents/plugins/marketplace.json`. The plugin's skill copies come from the source
skills and include the expanded documents. For more information, see the
[plugin installation guide](../../plugins/dogsled-core/README.md).

## Built-in Skill catalog API

The package root exports functions that read the manifest:

```ts
import {
  listSkills,
  getSkill,
  getCatalog,
  type SkillsManifest,
  type Skill,
} from '@bobsled-inc/skills';

const manifest = listSkills();
const skill = getSkill('dogsled-add-pipeline');
const integrationKinds = getCatalog('integration-kinds');
```

The `/dogsled` subpath exports the same functions. It's reserved for consumers that
want only the manifest, even if the package root grows:

```ts
import { listSkills } from '@bobsled-inc/skills/dogsled';
```

## Project document API

The `/project` subpath parses and loads a project's checked-in Project Skills and its
optional Project guide at run time:

```ts
import {
  buildProjectSkillDocumentsManifest,
  loadProjectGuideDocument,
  loadProjectSkillDocuments,
  parseProjectGuide,
  parseProjectSkill,
} from '@bobsled-inc/skills/project';

const registry = loadProjectSkillDocuments('/srv/my-dogsled-project');
const guide = loadProjectGuideDocument('/srv/my-dogsled-project');
const manifest = buildProjectSkillDocumentsManifest(registry, guide);
```

A Project guide follows these rules:

- Only a leading YAML mapping that has a `description` or `type: guide` is front
  matter. Other blocks stay in the Markdown body, and the parser ignores keys other
  than `description` and `type`.
- The file name is `AGENTS.md`, with that exact case. A symbolic link to a regular
  file inside the project is allowed.
- `byteLength` and the 32 KiB limit use the raw source bytes, before the parser
  normalizes text or trims the body.

The manifest's schema version depends on its content:

- Version 1: Skills without a guide. The manifest omits `guide`.
- Version 2: Skills and a guide. `guide` is required.
- Version 3: at least one Skill uses package fields, such as `resources` or
  `license`. `guide` is optional.
- Version 4: built with the `scopedGuides` option, which lists guides in a `guides`
  array.

Every version rejects unknown top-level fields.

This low-level subpath owns the strict Skill schemas, bounded file loading,
deterministic hashes, and reference validation that callers inject. Dogsled's project
integration is public through `@bobsled-inc/dogsled/project-skills`.

## Exposed skills

The manifest includes each `.agents/skills/<name>/SKILL.md` whose YAML front matter
has `exposed: true`. Skills without that flag are internal to Dogsled development.

## Dogsled agent hosts

Hosts that the Dogsled maintainers run can use this internal package as the bundled
source of Dogsled authoring and operating guidance. Load the manifest once, route by
trigger or name, and keep the selected Skill body in the agent's context while the
agent edits YAML or runs Dogsled commands:

```ts
import { getSkill, listSkills } from '@bobsled-inc/skills/dogsled';

const available = listSkills();
const entityResolution = getSkill('entity-resolution');
const cleaning = getSkill('dogsled-model-spec-cleaning');
```

For entity graph work, the two most important exposed skills are the following:

- `entity-resolution`: resolution spec authoring, full and incremental runs, the
  review workflow, the `get`, `match`, and `serve` access commands, PII scans, and
  right-to-erasure operations.
- `dogsled-model-spec-cleaning`: Model Spec cleaning expressions and entity graph
  `standardize.transforms`, including address normalization, UID2-compatible email
  normalization, `hmac_sha256`, and `pre_hashed` match keys.

The Dogsled Model Context Protocol (MCP) entity graph tools are read-only: `entity_search`, `entity_get`,
`entity_match`, `entity_relationships`, and `entity_explain`. When a host agent needs
to change graph state, it uses the explicit CLI and HTTP write commands that
`entity-resolution` documents, such as `match --mode stage`, `match --mode assign`, or
`forget`. A host must never infer a write from the name of a read-only MCP tool.

## Includes

A skill's source file in `.agents/skills/<name>/SKILL.md` can pull reference content
from elsewhere in the repository with two markers:

- `{{include: <repo-relative path>}}` includes the whole file.
- `{{include-section: <repo-relative path>#<heading>}}` includes one Markdown section:
  from the heading whose text exactly matches `<heading>` to the next heading of the
  same or a higher level.

The build script resolves the markers, so the agent always receives a self-contained
skill body.

## Release model

The package releases as follows:

- It's private and embedded in the single published `@bobsled-inc/dogsled` package.
- The manifest carries one SHA-256 hash across every resolved skill body and catalog.
  A change to a skill body, an included document, or a catalog value changes the hash,
  so consumers can cache on it. A change to front matter alone doesn't.
- Catalog values and exposed Skill names are append-only for agent hosts. Removing a
  value or a Skill is a breaking change that needs coordinated migration guidance.

## Development

To regenerate, build, and test the package, run the following commands from the
repository root:

```bash
pnpm --filter @bobsled-inc/skills generate:manifest  # regenerate src/generated-data.ts
pnpm --filter @bobsled-inc/skills build              # generate + bundle
pnpm --filter @bobsled-inc/skills typecheck
pnpm --filter @bobsled-inc/skills lint
pnpm --filter @bobsled-inc/skills test:unit
```

The `tests/generated-data.test.ts` test fails CI if the committed
`src/generated-data.ts` doesn't match a fresh build.

## Related documentation

- [Project guide and skills](../../docs/guides/project-skills.md): `AGENTS.md` and
  Project Skills in a project.
- [Dogsled Core plugin](../../plugins/dogsled-core/README.md): install the Built-in
  Skills in Claude Code or Codex.
