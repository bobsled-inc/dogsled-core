import type { ValidationIssue } from './loader.js';
import type { DiscoveredModel, ExpandedModelPipeline } from './loader.js';

/**
 * A model that refs a model run by another `type: models` pipeline reads that model's
 * table, so the two pipelines have to run in order. Model graphs are per pipeline, and a
 * ref that leaves a pipeline's own models is dropped from it, so nothing else orders the
 * pair. `start_after` does.
 *
 * Each cross-pipeline ref needs a pipeline that runs the referenced model and is a
 * transitive `start_after` ancestor of the pipeline that runs the model. Otherwise it is
 * `model_ref_pipeline_unordered`: a warning by default, and an error when either pipeline
 * of the pair uses `start_after`, so a Project that has not adopted `start_after` sees no
 * new failure. Synthetic default pipelines and disabled pipelines are left out.
 *
 * `expanded` is the project's expanded models pipelines, whose `startAfter` is resolved
 * (see `resolveAllModelPipelinesFromModels`). `startAfter` is set exactly for the
 * pipelines that author it.
 */
export function validateModelPipelineOrdering(
  expanded: readonly ExpandedModelPipeline[],
  models: Map<string, DiscoveredModel>,
  errors: ValidationIssue[],
  warnings: string[]
): void {
  const pipelines = expanded.filter((pipeline) => !pipeline.synthetic && pipeline.enabled);
  if (pipelines.length < 2) return;

  const refsByModel = new Map<string, string[]>();
  for (const [name, meta] of models) refsByModel.set(name.toLowerCase(), meta.refs ?? []);

  const ownersByModel = new Map<string, string[]>();
  for (const pipeline of pipelines) {
    for (const name of pipeline.models) {
      const key = name.toLowerCase();
      const owners = ownersByModel.get(key);
      if (owners && !owners.includes(pipeline.name)) owners.push(pipeline.name);
      else if (!owners) ownersByModel.set(key, [pipeline.name]);
    }
  }

  const upstreamOf = new Map<string, string[]>(
    expanded.map((pipeline) => [pipeline.name, pipeline.startAfter ?? []])
  );
  const usesStartAfter = new Set(
    pipelines
      .filter((pipeline) => pipeline.startAfter !== undefined)
      .map((pipeline) => pipeline.name)
  );
  const ancestorsCache = new Map<string, Set<string>>();
  const ancestorsOf = (name: string): Set<string> => {
    const cached = ancestorsCache.get(name);
    if (cached) return cached;
    const found = new Set<string>();
    const stack = [...(upstreamOf.get(name) ?? [])];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (found.has(next)) continue;
      found.add(next);
      stack.push(...(upstreamOf.get(next) ?? []));
    }
    ancestorsCache.set(name, found);
    return found;
  };

  // One finding per pipeline and set of owners, listing every ref that needs the order.
  const findings = new Map<string, { pipeline: string; owners: string[]; edges: string[] }>();
  for (const pipeline of pipelines) {
    const ancestors = ancestorsOf(pipeline.name);
    for (const model of pipeline.models) {
      for (const ref of refsByModel.get(model.toLowerCase()) ?? []) {
        const owners = ownersByModel.get(ref.toLowerCase());
        if (!owners || owners.includes(pipeline.name)) continue;
        if (owners.some((owner) => ancestors.has(owner))) continue;
        const sorted = [...owners].sort();
        const key = `${pipeline.name}\u0000${sorted.join('\u0000')}`;
        const finding = findings.get(key) ?? { pipeline: pipeline.name, owners: sorted, edges: [] };
        finding.edges.push(`"${model}" refs "${ref}"`);
        findings.set(key, finding);
      }
    }
  }

  for (const { pipeline, owners, edges } of findings.values()) {
    const owned = owners.map((owner) => `"${owner}"`).join(', ');
    const message =
      `model_ref_pipeline_unordered: Pipeline "${pipeline}" has models that read models run by pipeline ${owned} ` +
      `(${edges.join('; ')}), but it does not start after ${owners.length === 1 ? 'that pipeline' : 'any of them'}. ` +
      `Add ${owned} to start_after of "${pipeline}", directly or through other pipelines, so the models run in order.`;
    if (usesStartAfter.has(pipeline) || owners.some((owner) => usesStartAfter.has(owner))) {
      errors.push({ path: `dogsled.yml:pipelines.${pipeline}.start_after`, message });
    } else {
      warnings.push(message);
    }
  }
}
