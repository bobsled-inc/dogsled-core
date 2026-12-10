import { isExtractPipelineConfig, isModelsPipelineConfig, pipelineTriggerFor } from './schema.js';

import type { DogsledConfig } from './schema.js';
import type { ValidationIssue } from './loader.js';

/**
 * `start_after` on a `type: models` pipeline names the pipelines whose completed runs
 * start it. This module resolves the authored value into pipeline names and checks it
 * against the project's pipelines. It is shared by manifest generation and validation.
 */

function sortedByCodeUnit(names: Iterable<string>): string[] {
  return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * The extract pipelines `start_after: '*'` stands for: every enabled extract pipeline
 * that runs on a schedule. A pipeline that only runs by hand is left out, so a
 * manual one-off run does not hold up the models that follow the scheduled ones.
 */
function scheduledExtractPipelines(config: DogsledConfig): string[] {
  return sortedByCodeUnit(
    Object.entries(config.pipelines)
      .filter(
        ([, entry]) =>
          isExtractPipelineConfig(entry) &&
          entry.enabled !== false &&
          pipelineTriggerFor(entry.schedule) === 'schedule'
      )
      .map(([name]) => name)
  );
}

function isDisabled(config: DogsledConfig, name: string): boolean {
  const entry = config.pipelines[name];
  return entry !== undefined && 'enabled' in entry && entry.enabled === false;
}

/**
 * Resolve an authored `start_after` into sorted, unique pipeline names. A wildcard
 * expands to the scheduled extract pipelines. A disabled pipeline is dropped from an
 * explicit list because it never runs; {@link validateStartAfter} reports the drop.
 * Names that match no pipeline are kept so validation can report them.
 */
export function resolveStartAfter(config: DogsledConfig, authored: '*' | string[]): string[] {
  if (authored === '*') return scheduledExtractPipelines(config);
  return sortedByCodeUnit(new Set(authored.filter((name) => !isDisabled(config, name))));
}

function findCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const state = new Map<string, 'visiting' | 'done'>();
  const trail: string[] = [];
  const visit = (name: string): string[] | undefined => {
    if (state.get(name) === 'done') return undefined;
    if (state.get(name) === 'visiting') return [...trail.slice(trail.indexOf(name)), name];
    state.set(name, 'visiting');
    trail.push(name);
    for (const next of graph.get(name) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    trail.pop();
    state.set(name, 'done');
    return undefined;
  };
  for (const name of graph.keys()) {
    const cycle = visit(name);
    if (cycle) return cycle;
  }
  return undefined;
}

/**
 * Check every `start_after` in the project. Errors: a name that is no pipeline of the
 * project, a pipeline that follows itself, a target that cannot be followed
 * (an entity-graph pipeline), and a cycle between models pipelines. Warnings: a listed upstream that is disabled, and a pipeline left
 * with no upstream to follow.
 */
export function validateStartAfter(
  config: DogsledConfig,
  errors: ValidationIssue[],
  warnings: string[]
): void {
  const graph = new Map<string, string[]>();
  for (const [name, entry] of Object.entries(config.pipelines)) {
    if (!isModelsPipelineConfig(entry) || entry.start_after === undefined) continue;
    const path = `dogsled.yml:pipelines.${name}.start_after`;
    const upstreams = resolveStartAfter(config, entry.start_after);
    if (entry.start_after !== '*') {
      for (const listed of new Set(entry.start_after)) {
        if (isDisabled(config, listed)) {
          warnings.push(
            `start_after_upstream_disabled: Pipeline "${name}" lists "${listed}" in start_after, but that pipeline is disabled and never runs. It is left out.`
          );
        }
      }
    }
    if (upstreams.length === 0) {
      warnings.push(
        `start_after_no_upstreams: Pipeline "${name}" follows no pipeline, so it only runs when started by hand.`
      );
    }
    for (const upstream of upstreams) {
      const target = config.pipelines[upstream];
      if (upstream === name) {
        errors.push({
          path,
          message: `start_after_self: Pipeline "${name}" cannot start after itself.`,
        });
      } else if (target === undefined) {
        errors.push({
          path,
          message: `start_after_unknown_pipeline: Pipeline "${name}" starts after "${upstream}", which is not a pipeline in dogsled.yml.`,
        });
      } else if (target.type === 'entity-graph') {
        errors.push({
          path,
          message: `start_after_unsupported_pipeline: Pipeline "${name}" starts after "${upstream}", an entity-graph pipeline. Only extract pipelines and models pipelines can be followed.`,
        });
      }
    }
    if (entry.enabled !== false) {
      graph.set(
        name,
        upstreams.filter((upstream) => {
          const target = config.pipelines[upstream];
          return upstream !== name && target !== undefined && isModelsPipelineConfig(target);
        })
      );
    }
  }
  const cycle = findCycle(graph);
  if (cycle) {
    errors.push({
      path: `dogsled.yml:pipelines.${cycle[0]}.start_after`,
      message: `start_after_cycle: Pipelines start after each other in a cycle: ${cycle.join(' -> ')}.`,
    });
  }
}
