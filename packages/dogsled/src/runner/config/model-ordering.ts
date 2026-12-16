/**
 * Ordering between models pipelines. A pipeline runs only its own models, so a ref to a
 * model that another pipeline owns is an edge the run does not wait for. A Project that
 * chains its pipelines with `start_after` has to keep those edges in order: the pipeline
 * that owns the upstream model must come earlier in the chain.
 */

import type { DiscoveredModel } from './model-discovery.js';
import { discoverProjectModels } from './model-discovery.js';
import type { DogsledProject } from './project-files.js';
import type { DogsledConfig } from './schema.js';

import type { ExpandedModelPipeline, ValidationIssue } from './loader.js';

/** The pipelines a pipeline waits for, directly or through other pipelines. */
function startAfterAncestors(
  name: string,
  startAfterOf: ReadonlyMap<string, readonly string[]>
): Set<string> {
  const seen = new Set<string>();
  const stack = [...(startAfterOf.get(name) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(startAfterOf.get(next) ?? []));
  }
  return seen;
}

/**
 * Report each pair of models pipelines where one holds a model that refs a model of the
 * other, and the other is not a `start_after` ancestor. It is a warning, and an error
 * when either pipeline of the pair uses `start_after`, so a Project that does not chain
 * its pipelines sees no new failure. The synthetic default pipelines are left out.
 */
export function orderingIssues(
  pipelines: readonly ExpandedModelPipeline[],
  discovered: ReadonlyMap<string, DiscoveredModel>
): { errors: ValidationIssue[]; warnings: string[] } {
  const authored = pipelines.filter((pipeline) => !pipeline.synthetic && pipeline.enabled);
  const startAfterOf = new Map(authored.map((p) => [p.name, p.startAfter ?? []] as const));
  const metaByCanonical = new Map([...discovered].map(([n, meta]) => [n.toLowerCase(), meta]));
  const owners = new Map<string, Set<string>>();
  for (const pipeline of authored) {
    for (const model of pipeline.models) {
      const key = model.toLowerCase();
      owners.set(key, (owners.get(key) ?? new Set()).add(pipeline.name));
    }
  }

  const errors: ValidationIssue[] = [];
  const warnings: string[] = [];
  for (const pipeline of authored) {
    const ancestors = startAfterAncestors(pipeline.name, startAfterOf);
    const reported = new Set<string>();
    for (const model of pipeline.models) {
      for (const ref of metaByCanonical.get(model.toLowerCase())?.refs ?? []) {
        const refOwners = owners.get(ref.toLowerCase());
        if (refOwners === undefined || refOwners.has(pipeline.name)) continue;
        for (const owner of [...refOwners].sort()) {
          if (ancestors.has(owner) || reported.has(owner)) continue;
          reported.add(owner);
          const message =
            `model_ref_pipeline_unordered: model "${model}" in pipeline "${pipeline.name}" refs "${ref}", ` +
            `which pipeline "${owner}" runs, and "${pipeline.name}" does not start after "${owner}". ` +
            `Add "${owner}" to start_after, or move the models into one pipeline.`;
          if (
            (startAfterOf.get(pipeline.name)?.length ?? 0) > 0 ||
            (startAfterOf.get(owner)?.length ?? 0) > 0
          ) {
            errors.push({ path: `dogsled.yml:pipelines.${pipeline.name}.start_after`, message });
          } else {
            warnings.push(message);
          }
        }
      }
    }
  }
  return { errors, warnings };
}

export function validateModelPipelineOrdering(
  config: DogsledConfig,
  project: DogsledProject,
  expand: (models: Map<string, DiscoveredModel>) => ExpandedModelPipeline[],
  errors: ValidationIssue[],
  warnings: string[]
): void {
  let discovered: Map<string, DiscoveredModel>;
  let pipelines: ExpandedModelPipeline[];
  try {
    discovered = discoverProjectModels(config, project);
    pipelines = expand(discovered);
  } catch {
    // A Project that cannot be read, or a selector that names no model, is reported by
    // the membership check.
    return;
  }
  const found = orderingIssues(pipelines, discovered);
  errors.push(...found.errors);
  warnings.push(...found.warnings);
}
