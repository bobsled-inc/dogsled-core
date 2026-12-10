import { projectResources, type DogsledProject } from './project-files.js';
import { parseResourceSelector } from './resource-selector.js';

import type { ResolvedPipeline, ResolvedResource, ValidationIssue } from './loader.js';

/**
 * The resources a run was asked for by name. A task of a managed run lists its
 * resources explicitly, and its sandbox holds only some of the Project's files,
 * so these names are authoritative: they are never checked against a selector.
 */
export interface ResourceSelection {
  readonly pipeline: string;
  readonly resources: readonly string[];
}

const SELECTED_NAMES_SHOWN = 5;

interface SourceResource {
  /** The name a pipeline lists for the resource. */
  readonly name: string;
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
 * The name for a file in a folder is its path below `resources/<source>/` without the
 * extension, the same path-like name a pipeline can list by hand. A file at the top of
 * the source folder has no folder to put in a path, so it keeps its declared name.
 */
function indexSourceResources(project: DogsledProject): Map<string, SourceFolderIndex> {
  const bySource = new Map<string, SourceResource[]>();
  for (const resource of projectResources(project)) {
    const match = RESOURCE_FILE_PATH.exec(resource.entry.path);
    if (!match || match[1] !== resource.integration) continue;
    const relative = match[2]!;
    const slash = relative.lastIndexOf('/');
    const entry: SourceResource =
      slash === -1
        ? { name: resource.name, folder: '' }
        : { name: relative, folder: relative.slice(0, slash) };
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

function namesForSelector(selector: string, index: SourceFolderIndex | undefined): string[] {
  const parsed = parseResourceSelector(selector);
  if (parsed.status !== 'selector' || index === undefined) return [];
  const { selector: shape } = parsed;
  if (shape.kind === 'all') return index.all.map((entry) => entry.name);
  const direct = index.byFolder.get(shape.folder)?.map((entry) => entry.name) ?? [];
  if (!shape.recursive) return direct;
  const below = `${shape.folder}/`;
  const names = [...direct];
  for (const [folder, entries] of index.byFolder) {
    if (folder.startsWith(below)) names.push(...entries.map((entry) => entry.name));
  }
  return names;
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
 * Replace each pipeline's resource selectors with the resources they select.
 *
 * A pipeline that authors selectors ends with explicit resources only, sorted by name
 * in code-unit order so the expansion never depends on file-system or index order.
 * A resource listed by name keeps its overrides and replaces the selector's default
 * for it. A selector that matches nothing is `resource_selector_empty`; two enabled
 * pipelines of one source whose selectors pick the same resource is
 * `resource_selected_twice`, and a selector that picks a resource another pipeline
 * lists by name is a warning.
 *
 * With a `selection`, the run names its resources: the selected pipeline lists exactly
 * those names, and no pipeline's selectors are expanded or checked.
 */
export function expandResourceSelectors(
  pipelines: ResolvedPipeline[],
  project: DogsledProject,
  errors: ValidationIssue[],
  warnings: string[],
  selection?: ResourceSelection
): void {
  if (!pipelines.some((pipeline) => pipeline.resourceSelectors !== undefined)) return;

  if (selection !== undefined) {
    for (const pipeline of pipelines) {
      if (pipeline.resourceSelectors === undefined) continue;
      if (pipeline.name === selection.pipeline) {
        const explicit = new Map(pipeline.resources.map((resource) => [resource.name, resource]));
        pipeline.resources = selection.resources.map((name) => explicit.get(name) ?? { name });
      }
      delete pipeline.resourceSelectors;
    }
    return;
  }

  const indexes = indexSourceResources(project);
  const selectedByPipeline = new Map<string, Set<string>>();

  for (const pipeline of pipelines) {
    const selectors = pipeline.resourceSelectors;
    if (selectors === undefined) continue;
    delete pipeline.resourceSelectors;

    const explicit = new Map<string, ResolvedResource>();
    for (const resource of pipeline.resources) {
      if (!explicit.has(resource.name)) explicit.set(resource.name, resource);
    }
    const index = indexes.get(pipeline.source);
    const selected = new Set<string>();
    for (const selector of selectors) {
      const matches = namesForSelector(selector, index);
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
      for (const name of matches) if (!explicit.has(name)) selected.add(name);
    }

    // An explicit entry listed twice stays listed twice so duplicate validation reports it.
    pipeline.resources = [
      ...pipeline.resources,
      ...[...selected].map((name): ResolvedResource => ({ name })),
    ].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    selectedByPipeline.set(pipeline.name, selected);
  }

  reportOverlaps(pipelines, selectedByPipeline, errors, warnings);
}

/**
 * Two enabled pipelines of one source that both load a resource write it twice.
 * Pipelines that list the same resource by name are not checked: that has always
 * been allowed. Only a selector can pick a resource by accident.
 */
function reportOverlaps(
  pipelines: readonly ResolvedPipeline[],
  selectedByPipeline: ReadonlyMap<string, ReadonlySet<string>>,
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

    // Group the resources by the set of pipelines that pick them, so one message
    // names every resource two pipelines share instead of one message per resource.
    const selectedTwice = new Map<string, { pipelines: string[]; names: string[] }>();
    const selectedAndListed = new Map<
      string,
      { selecting: string; listing: string; names: string[] }
    >();
    const selectors = new Map<string, string[]>();
    const listers = new Map<string, string[]>();
    for (const pipeline of group) {
      for (const name of selectedByPipeline.get(pipeline.name) ?? []) {
        const list = selectors.get(name);
        if (list) list.push(pipeline.name);
        else selectors.set(name, [pipeline.name]);
      }
      const selected = selectedByPipeline.get(pipeline.name);
      for (const name of new Set(pipeline.resources.map((resource) => resource.name))) {
        if (selected?.has(name)) continue;
        const list = listers.get(name);
        if (list) list.push(pipeline.name);
        else listers.set(name, [pipeline.name]);
      }
    }
    for (const [name, selecting] of selectors) {
      if (selecting.length > 1) {
        const key = selecting.join('\u0000');
        const entry = selectedTwice.get(key) ?? { pipelines: selecting, names: [] };
        entry.names.push(name);
        selectedTwice.set(key, entry);
      }
      for (const listing of listers.get(name) ?? []) {
        for (const selector of selecting) {
          if (selector === listing) continue;
          const key = `${selector}\u0000${listing}`;
          const entry = selectedAndListed.get(key) ?? { selecting: selector, listing, names: [] };
          entry.names.push(name);
          selectedAndListed.set(key, entry);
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
    for (const { selecting, listing, names } of selectedAndListed.values()) {
      warnings.push(
        `Pipeline "${selecting}" selects ${names.length} resource(s) that pipeline "${listing}" ` +
          `lists by name, so both load them: ${listNames(sortedByCodeUnit(names))}.`
      );
    }
  }
}
