import { documentResources } from './embed-streams.js';
import { findProjectResource, projectResources, type DogsledProject } from './project-files.js';
import { resolveEntityVariant } from './resolve-entity.js';
import { parseResourceSelector } from './resource-selector.js';

import type {
  IntegrationsLib,
  ResolvedPipeline,
  ResolvedResource,
  ValidationIssue,
} from './loader.js';

/**
 * The resources a run was asked for by name. A task of a managed run lists its
 * resources explicitly and holds only some of the Project's files, so the selectors are
 * not expanded. Each name is still checked against the pipeline: a run can load only a
 * resource the pipeline selects or lists.
 */
export interface ResourceSelection {
  readonly pipeline: string;
  readonly resources: readonly string[];
}

const SELECTED_NAMES_SHOWN = 5;

interface SourceResource {
  /** The name a pipeline lists for the resource. */
  readonly name: string;
  /** The resource file's project-relative path, which identifies the resource. */
  readonly path: string;
  /** The resource file's folder below `resources/<source>/`, `''` at the top. */
  readonly folder: string;
}

interface SourceFolderIndex {
  readonly all: readonly SourceResource[];
  readonly byFolder: ReadonlyMap<string, readonly SourceResource[]>;
}

const RESOURCE_FILE_PATH = /^resources\/([^/]+)\/(.+)\.ya?ml$/i;

/**
 * One pass over the Project's resources: for each source, the resource files below
 * `resources/<source>/` that declare that source, listed by folder. A file under
 * another source's folder that declares a different integration belongs to neither.
 *
 * A selected resource is listed by its declared name, the name the extractor selects
 * it by and the name `for_each`, embed streams and overrides use. A pipeline that
 * listed the resource by hand would write the same name. The declared name is unique
 * per source, so it resolves to exactly the file the selector matched. A declared name
 * that itself contains a path separator would be read as a path, so such a resource is
 * listed by its path below `resources/<source>/` instead.
 */
function indexSourceResources(project: DogsledProject): Map<string, SourceFolderIndex> {
  const bySource = new Map<string, SourceResource[]>();
  for (const resource of projectResources(project)) {
    const match = RESOURCE_FILE_PATH.exec(resource.entry.path);
    if (!match || match[1] !== resource.integration) continue;
    const relative = match[2]!;
    const slash = relative.lastIndexOf('/');
    const entry: SourceResource = {
      name: /[\\/]/.test(resource.name) ? relative : resource.name,
      path: resource.entry.path,
      folder: slash === -1 ? '' : relative.slice(0, slash),
    };
    const list = bySource.get(resource.integration);
    if (list) list.push(entry);
    else bySource.set(resource.integration, [entry]);
  }
  const indexes = new Map<string, SourceFolderIndex>();
  for (const [source, all] of bySource) {
    const byFolder = new Map<string, SourceResource[]>();
    for (const entry of all) {
      const list = byFolder.get(entry.folder);
      if (list) list.push(entry);
      else byFolder.set(entry.folder, [entry]);
    }
    indexes.set(source, { all, byFolder });
  }
  return indexes;
}

/**
 * The folder of the resource file a pipeline names, below `resources/<source>/` and
 * `/`-separated. `undefined` for a resource at the top of that folder and for one with
 * no file there (a bundled resource, or a file that belongs to another source).
 */
export function resourceFolderOf(
  project: DogsledProject,
  source: string,
  name: string
): string | undefined {
  const file = findProjectResource(project, source, name);
  if (file === undefined) return undefined;
  const match = RESOURCE_FILE_PATH.exec(file.entry.path);
  if (!match || match[1] !== file.integration) return undefined;
  const relative = match[2]!;
  const slash = relative.lastIndexOf('/');
  return slash === -1 ? undefined : relative.slice(0, slash);
}

function matchesForSelector(
  selector: string,
  index: SourceFolderIndex | undefined
): readonly SourceResource[] {
  const parsed = parseResourceSelector(selector);
  if (parsed.status !== 'selector' || index === undefined) return [];
  const { selector: shape } = parsed;
  if (shape.kind === 'all') return index.all;
  const direct = index.byFolder.get(shape.folder) ?? [];
  if (!shape.recursive) return direct;
  const below = `${shape.folder}/`;
  const matches = [...direct];
  for (const [folder, entries] of index.byFolder) {
    if (folder.startsWith(below)) matches.push(...entries);
  }
  return matches;
}

/**
 * What identifies the resource a pipeline lists: its file, whether the pipeline names it
 * by its declared name or by its path, or else the name itself (a bundled resource).
 */
function resourceKey(project: DogsledProject, source: string, name: string): string {
  return findProjectResource(project, source, name)?.entry.path ?? `name:${name}`;
}

function describeSelectorScope(selector: string, source: string): string {
  const parsed = parseResourceSelector(selector);
  if (parsed.status !== 'selector') return `resources/${source}/`;
  return parsed.selector.kind === 'all'
    ? `resources/${source}/`
    : `resources/${source}/${parsed.selector.folder}/${parsed.selector.recursive ? ' or below' : ''}`;
}

function sortedByCodeUnit(names: Iterable<string>): string[] {
  return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function listNames(names: readonly string[]): string {
  const shown = names.slice(0, SELECTED_NAMES_SHOWN).join(', ');
  return names.length > SELECTED_NAMES_SHOWN
    ? `${shown}, and ${names.length - SELECTED_NAMES_SHOWN} more`
    : shown;
}

/**
 * A run that holds only some of a pipeline's resources embeds only their streams. The
 * other streams belong to other tasks, and their resources are not part of this run to
 * validate against. A pipeline left with no stream to embed has nothing to embed here.
 */
function narrowEmbed(pipeline: ResolvedPipeline, project: DogsledProject): void {
  if (pipeline.embed === undefined) return;
  // Stream keys are declared names, so a resource run by its path counts by its declared name.
  const running = new Set(
    pipeline.resources.flatMap((resource) => [
      resource.name,
      findProjectResource(project, pipeline.source, resource.name)?.name ?? resource.name,
    ])
  );
  // An exact chunk-stream key belongs to the document resource it is named for, and only that.
  const documents = new Set(documentResources(pipeline, project).map((document) => document.name));
  const streams = Object.fromEntries(
    Object.entries(pipeline.embed.streams).filter(
      ([stream]) =>
        running.has(stream) ||
        (stream.endsWith('__chunks') && documents.has(stream.slice(0, -'__chunks'.length)))
    )
  );
  if (Object.keys(streams).length === 0) delete pipeline.embed;
  else pipeline.embed = { ...pipeline.embed, streams };
}

/**
 * The pipeline's resources for a run that names them. Each name must be a resource the
 * pipeline selects or lists, and the task holds the file of each resource it names, so
 * that file's path is what a selector matches. A resource listed by name keeps its
 * overrides, whether the run names it as authored, by its declared name, by its path or
 * by the variant an entity name resolves to. The extractor selects by declared name, so a
 * resource named by its path runs under that name and keeps the path as `requestedName`.
 */
function selectNamedResources(
  pipeline: ResolvedPipeline,
  project: DogsledProject,
  lib: IntegrationsLib | undefined,
  selection: ResourceSelection,
  errors: ValidationIssue[]
): void {
  const resolved: ResolvedPipeline = {
    ...pipeline,
    resources: pipeline.resources.map((resource) => ({ ...resource })),
  };
  if (lib) {
    try {
      resolveEntityVariant(resolved, lib, project, []);
    } catch {
      // Validation reports resolution failures; matching falls back to authored names.
    }
  }
  const explicit = new Map<string, ResolvedResource>();
  pipeline.resources.forEach((resource, position) => {
    const names = [resource.name, resolved.resources[position]?.name ?? resource.name];
    for (const name of names) {
      const key = resourceKey(project, pipeline.source, name);
      if (!explicit.has(key)) explicit.set(key, resource);
    }
  });

  const selectedPaths = new Set<string>();
  const index = indexSourceResources(project).get(pipeline.source);
  for (const selector of pipeline.resourceSelectors ?? []) {
    for (const match of matchesForSelector(selector, index)) selectedPaths.add(match.path);
  }
  const resources: ResolvedResource[] = [];
  for (const name of selection.resources) {
    const file = findProjectResource(project, pipeline.source, name);
    const authored = explicit.get(file?.entry.path ?? `name:${name}`);
    if (authored === undefined && !(file !== undefined && selectedPaths.has(file.entry.path))) {
      errors.push({
        path: `dogsled.yml:pipelines.${pipeline.name}.resources`,
        message:
          `resource_not_selected: Resource "${name}" is not selected by pipeline "${pipeline.name}". ` +
          "A run can name only resources the pipeline selects: list it in the pipeline's resources, " +
          'or select its folder.',
      });
      continue;
    }
    // A declared name that is itself a path stays the name the run asked for.
    const declared = file !== undefined && !/[\\/]/.test(file.name) ? file.name : name;
    resources.push({
      ...authored,
      name: declared,
      ...(declared === name ? {} : { requestedName: name }),
    });
  }
  pipeline.resources = resources;
}

/**
 * Replace each pipeline's resource selectors with the resources they select.
 *
 * A pipeline that authors selectors ends with explicit resources only, sorted by name
 * in code-unit order so the expansion never depends on file-system or index order.
 * A resource listed by name keeps its overrides and replaces the selector's default
 * for it, and is then listed by its declared name like the rest. A selector that matches nothing is `resource_selector_empty`; two enabled
 * pipelines of one source whose selectors pick the same resource is
 * `resource_selected_twice`, and a selector that picks a resource another pipeline
 * lists by name is a warning.
 *
 * With a `selection`, the run names its resources: the selected pipeline lists exactly
 * those names, each checked against its selectors and entries, and no pipeline's
 * selectors are expanded or checked for overlap.
 */
export function expandResourceSelectors(
  pipelines: ResolvedPipeline[],
  project: DogsledProject,
  errors: ValidationIssue[],
  warnings: string[],
  selection?: ResourceSelection,
  lib?: IntegrationsLib
): void {
  if (!pipelines.some((pipeline) => pipeline.resourceSelectors !== undefined)) return;

  if (selection !== undefined) {
    for (const pipeline of pipelines) {
      if (pipeline.resourceSelectors === undefined) continue;
      if (pipeline.name === selection.pipeline) {
        selectNamedResources(pipeline, project, lib, selection, errors);
      }
      // Another pipeline's resources are not part of this run, so neither are its streams.
      narrowEmbed(pipeline, project);
      delete pipeline.resourceSelectors;
    }
    return;
  }

  const indexes = indexSourceResources(project);
  const selectedByPipeline = new Map<string, Map<string, string>>();

  for (const pipeline of pipelines) {
    const selectors = pipeline.resourceSelectors;
    if (selectors === undefined) continue;
    delete pipeline.resourceSelectors;

    // A resource listed by name, by its declared name or its path, keeps the entry as authored.
    const explicit = new Set(
      pipeline.resources.map((resource) => resourceKey(project, pipeline.source, resource.name))
    );
    const index = indexes.get(pipeline.source);
    const selected = new Map<string, string>();
    const declaredNames = new Map<string, string>();
    for (const selector of selectors) {
      const matches = matchesForSelector(selector, index);
      if (matches.length === 0) {
        errors.push({
          path: `dogsled.yml:pipelines.${pipeline.name}.resources`,
          message:
            `resource_selector_empty: Selector "${selector}" in pipeline "${pipeline.name}" matches no resource ` +
            `files in ${describeSelectorScope(selector, pipeline.source)} that declare source "${pipeline.source}". ` +
            'Check the folder name, or remove the selector.',
        });
        continue;
      }
      for (const match of matches) {
        declaredNames.set(match.path, match.name);
        if (!explicit.has(match.path)) selected.set(match.path, match.name);
      }
    }

    // An entry that replaces a selected resource keeps its settings and takes the declared
    // name too: the extractor, `for_each` parents and embed streams all use that name.
    pipeline.resources = pipeline.resources.map((resource) => {
      const declared = declaredNames.get(resourceKey(project, pipeline.source, resource.name));
      return declared === undefined || declared === resource.name
        ? resource
        : { ...resource, name: declared };
    });

    // An explicit entry listed twice stays listed twice so duplicate validation reports it.
    pipeline.resources = [
      ...pipeline.resources,
      ...[...selected.values()].map((name): ResolvedResource => ({ name })),
    ].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    selectedByPipeline.set(pipeline.name, selected);
  }

  reportOverlaps(pipelines, project, selectedByPipeline, errors, warnings);
}

/**
 * Two enabled pipelines of one source that both load a resource write it twice.
 * Pipelines that list the same resource by name are not checked: that has always
 * been allowed. Only a selector can pick a resource by accident.
 */
function reportOverlaps(
  pipelines: readonly ResolvedPipeline[],
  project: DogsledProject,
  selectedByPipeline: ReadonlyMap<string, ReadonlyMap<string, string>>,
  errors: ValidationIssue[],
  warnings: string[]
): void {
  const bySource = new Map<string, ResolvedPipeline[]>();
  for (const pipeline of pipelines) {
    if (pipeline.enabled === false) continue;
    const list = bySource.get(pipeline.source);
    if (list) list.push(pipeline);
    else bySource.set(pipeline.source, [pipeline]);
  }

  for (const [source, group] of bySource) {
    if (!group.some((pipeline) => selectedByPipeline.has(pipeline.name))) continue;

    // Resources are compared by file. Group them by the pipelines involved, so one message
    // names every resource two pipelines share instead of one message per resource.
    const selecting = new Map<string, { name: string; pipelines: string[] }>();
    const listing = new Map<string, string[]>();
    for (const pipeline of group) {
      const selected = selectedByPipeline.get(pipeline.name);
      for (const [key, name] of selected ?? []) {
        const entry = selecting.get(key);
        if (entry) entry.pipelines.push(pipeline.name);
        else selecting.set(key, { name, pipelines: [pipeline.name] });
      }
      const listed = new Set(
        pipeline.resources.map((resource) => resourceKey(project, source, resource.name))
      );
      for (const key of listed) {
        if (selected?.has(key)) continue;
        const list = listing.get(key);
        if (list) list.push(pipeline.name);
        else listing.set(key, [pipeline.name]);
      }
    }

    const selectedTwice = new Map<string, { pipelines: string[]; names: string[] }>();
    const selectedAndListed = new Map<
      string,
      { selecting: string; listing: string; names: string[] }
    >();
    for (const [key, { name, pipelines: selectors }] of selecting) {
      if (selectors.length > 1) {
        const groupKey = selectors.join('\u0000');
        const entry = selectedTwice.get(groupKey) ?? { pipelines: selectors, names: [] };
        entry.names.push(name);
        selectedTwice.set(groupKey, entry);
      }
      for (const lister of listing.get(key) ?? []) {
        for (const selector of selectors) {
          if (selector === lister) continue;
          const pair = `${selector}\u0000${lister}`;
          const entry = selectedAndListed.get(pair) ?? {
            selecting: selector,
            listing: lister,
            names: [],
          };
          entry.names.push(name);
          selectedAndListed.set(pair, entry);
        }
      }
    }

    for (const { pipelines: names, names: shared } of selectedTwice.values()) {
      errors.push({
        path: `dogsled.yml:pipelines.${names[0]}.resources`,
        message:
          `resource_selected_twice: Pipelines ${names.map((name) => `"${name}"`).join(' and ')} ` +
          `of source "${source}" both select ${shared.length} resource(s) with a selector: ` +
          `${listNames(sortedByCodeUnit(shared))}. Narrow a selector so each resource belongs to one pipeline.`,
      });
    }
    for (const { selecting: selector, listing: lister, names } of selectedAndListed.values()) {
      warnings.push(
        `Pipeline "${selector}" selects ${names.length} resource(s) that pipeline "${lister}" ` +
          `lists by name, so both load them: ${listNames(sortedByCodeUnit(names))}.`
      );
    }
  }
}
