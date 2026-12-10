/**
 * Project files for `dogsled.yml` validation and manifest generation.
 *
 * One project index serves every check: resources are found by their declared
 * integration and name wherever they live, never by folder or filename. The
 * index has already refused symbolic links and paths outside the project.
 */

import * as path from 'node:path';

import {
  assertValidProjectIndex,
  buildProjectIndex,
  configuredResourcesFolder,
  documentName,
  duplicateIdentityIssues,
  entriesOfKind,
  entryFilePath,
  resourceIntegration,
  scanProject,
  type ProjectIndex,
  type ProjectIndexEntry,
  type ProjectIndexError,
} from '@bobsled-inc/project-index';

import type { ValidationIssue } from './loader.js';

export interface DogsledProject {
  /** Absolute project root. */
  readonly root: string;
  readonly index: ProjectIndex;
  /**
   * The folder whose `<integration>/` subfolders own resources that declare
   * no integration: the extractor configuration's `resources_dir`, or
   * `resources`. The extractor resolves resources the same way.
   */
  readonly resourcesFolder: string;
}

/**
 * Open the project at `root`, reusing a prebuilt index when the caller has one.
 * A root that does not exist is an empty project, so validation reports what
 * is missing instead of failing on the directory.
 */
export function openDogsledProject(root: string, index?: ProjectIndex): DogsledProject {
  const project = openProjectForLookup(root, index);
  assertValidProjectIndex(project.index);
  return project;
}

/**
 * Open the project at `root` to look up single files in it. Unlike `openDogsledProject`,
 * a problem in another file is left to the loaders that need the whole project.
 */
export function openProjectForLookup(root: string, index?: ProjectIndex): DogsledProject {
  const absoluteRoot = path.resolve(root);
  const resolved = index ?? scanExistingProject(absoluteRoot);
  return {
    root: absoluteRoot,
    index: resolved,
    resourcesFolder: configuredResourcesFolder(resolved),
  };
}

function scanExistingProject(root: string): ProjectIndex {
  try {
    return scanProject(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return buildProjectIndex(root, []);
    throw error;
  }
}

/**
 * The problems a `ProjectIndexError` lists, as validation issues. Paths are
 * relative to `folder` when the index belongs to another project folder.
 */
export function projectFileIssues(error: ProjectIndexError, folder?: string): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: folder === undefined ? issue.path : path.posix.join(folder, issue.path),
    message: issue.message,
  }));
}

export interface ProjectResource {
  readonly integration: string;
  readonly name: string;
  readonly entry: ProjectIndexEntry;
  /** Absolute path of the resource file. */
  readonly filePath: string;
}

interface ProjectResourceLookup {
  readonly all: readonly ProjectResource[];
  /** The first resource, in index order, for each `<integration>/<name>` identity. */
  readonly byIdentity: ReadonlyMap<string, ProjectResource>;
  /** The first resource, in index order, for each project-relative file path. */
  readonly byPath: ReadonlyMap<string, ProjectResource>;
  readonly orderOf: ReadonlyMap<ProjectResource, number>;
}

// One pass over the project index serves every resource lookup in a validation.
// A project with thousands of resources would otherwise rescan the index for each
// resource a pipeline names.
const resourceLookups = new WeakMap<ProjectIndex, Map<string, ProjectResourceLookup>>();

function resourceIdentityKey(integration: string, name: string): string {
  return `${integration}\u0000${name}`;
}

function projectResourceLookup(project: DogsledProject): ProjectResourceLookup {
  let byFolder = resourceLookups.get(project.index);
  if (byFolder === undefined) {
    byFolder = new Map();
    resourceLookups.set(project.index, byFolder);
  }
  const cached = byFolder.get(project.resourcesFolder);
  if (cached !== undefined) return cached;

  const all = entriesOfKind(project.index, 'resource').flatMap((entry) => {
    const integration = resourceIntegration(entry, project.resourcesFolder);
    const name = documentName(entry);
    return integration && name
      ? [{ integration, name, entry, filePath: entryFilePath(project.index, entry) }]
      : [];
  });
  const byIdentity = new Map<string, ProjectResource>();
  const byPath = new Map<string, ProjectResource>();
  const orderOf = new Map<ProjectResource, number>();
  all.forEach((resource, position) => {
    orderOf.set(resource, position);
    const identity = resourceIdentityKey(resource.integration, resource.name);
    if (!byIdentity.has(identity)) byIdentity.set(identity, resource);
    if (!byPath.has(resource.entry.path)) byPath.set(resource.entry.path, resource);
  });
  const lookup = { all, byIdentity, byPath, orderOf };
  byFolder.set(project.resourcesFolder, lookup);
  return lookup;
}

/** Every project resource that declares (or, at a conventional path, implies) its owner. */
export function projectResources(project: DogsledProject): readonly ProjectResource[] {
  return projectResourceLookup(project).all;
}

/**
 * The resource file at `resources/<source>/<name>.yml` or `.yaml`, whatever
 * integration it declares.
 */
export function resourceInSourceFolder(
  project: DogsledProject,
  source: string,
  name: string
): ProjectResource | undefined {
  const lookup = projectResourceLookup(project);
  const found = [`resources/${source}/${name}.yml`, `resources/${source}/${name}.yaml`]
    .map((candidate) => lookup.byPath.get(candidate))
    .filter((resource): resource is ProjectResource => resource !== undefined);
  // The first match in index order wins, as when the index is searched in order.
  return found.sort((left, right) => lookup.orderOf.get(left)! - lookup.orderOf.get(right)!)[0];
}

/**
 * The project resource a pipeline names. A bare name matches a resource's
 * declared `name` for the pipeline's source. A path-like name keeps its
 * original meaning: a file below the conventional `resources/<source>/` folder.
 */
export function findProjectResource(
  project: DogsledProject,
  source: string,
  name: string
): ProjectResource | undefined {
  if (/[\\/]/.test(name)) return resourceInSourceFolder(project, source, name);
  return projectResourceLookup(project).byIdentity.get(resourceIdentityKey(source, name));
}

/**
 * Resource problems that make a project's resources ambiguous: a resource
 * with no owner outside `<resources folder>/<integration>/`, and two
 * resources with the same integration and name.
 */
export function projectResourceIssues(project: DogsledProject): ValidationIssue[] {
  const unowned = entriesOfKind(project.index, 'resource')
    .filter((entry) => resourceIntegration(entry, project.resourcesFolder) === undefined)
    .map((entry) => ({
      path: entry.path,
      message: `The resource declares no integration. Add integration: <name>, or keep it under ${project.resourcesFolder || '.'}/<integration>/.`,
    }));
  const duplicates = duplicateIdentityIssues(
    projectResources(project).map((resource) => ({
      path: resource.entry.path,
      identity: `${resource.integration}/${resource.name}`,
    })),
    (resource) => resource.identity,
    'resource'
  ).map((issue) => ({ path: issue.path, message: issue.message }));
  return [...unowned, ...duplicates];
}
