import { resolveSelection, type SelectableNode } from '@bobsled-inc/model-spec/selection';
import { CommandError } from '@bobsled-inc/protocol';

import type { ResolvedModelPipeline, ValidationIssue } from './loader.js';
import type { DiscoveredModel } from './model-discovery.js';

/**
 * dbt-style selectors in the `models:` list of a `type: models` pipeline.
 *
 * An entry is a selector when it uses an operator of the shared model-selection grammar
 * (`+x`, `x+`, `+x+`, `tag:x`) or a comma, which the grammar rejects with its own error
 * so the syntax stays reserved. Every other entry is a plain model name. A list of plain
 * names passes through verbatim, in the authored order, exactly as before selectors
 * existed.
 */
export function isModelSelector(entry: string): boolean {
  const token = entry.trim();
  return (
    token.startsWith('+') || token.endsWith('+') || token.startsWith('tag:') || token.includes(',')
  );
}

/**
 * The project's models as selectable nodes in topological order: a model comes after the
 * models it refs. Ties break by lowercase name, so the order is the same on every machine
 * whatever order discovery walked the files in. Models caught in a ref cycle come last in
 * the same name order; the model compiler reports the cycle itself.
 */
function topologicalNodes(models: Map<string, DiscoveredModel>): SelectableNode[] {
  const byCanonical = new Map<string, SelectableNode>();
  for (const [name, meta] of models) {
    byCanonical.set(name.toLowerCase(), {
      name,
      refs: meta.refs ?? [],
      ...(meta.tags !== undefined ? { tags: meta.tags } : {}),
    });
  }
  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [key, node] of byCanonical) {
    const upstream = new Set<string>();
    for (const ref of node.refs) {
      const parent = ref.toLowerCase();
      if (parent !== key && byCanonical.has(parent)) upstream.add(parent);
    }
    pending.set(key, upstream.size);
    for (const parent of upstream) {
      const list = dependents.get(parent);
      if (list) list.push(key);
      else dependents.set(parent, [key]);
    }
  }
  const byName = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0;
  const ready = [...pending].filter(([, count]) => count === 0).map(([key]) => key);
  const ordered: SelectableNode[] = [];
  const placed = new Set<string>();
  while (ready.length > 0) {
    ready.sort(byName);
    const key = ready.shift()!;
    placed.add(key);
    ordered.push(byCanonical.get(key)!);
    for (const child of dependents.get(key) ?? []) {
      const left = pending.get(child)! - 1;
      pending.set(child, left);
      if (left === 0) ready.push(child);
    }
  }
  const cyclic = [...byCanonical.keys()].filter((key) => !placed.has(key)).sort(byName);
  for (const key of cyclic) ordered.push(byCanonical.get(key)!);
  return ordered;
}

export interface ModelSelection {
  /** The models the pipeline runs: on its connection, in topological order. */
  models: string[];
  /** Models the selectors reached on other connections, left out of `models`. */
  clipped: string[];
}

/**
 * Resolve the authored `models:` entries of a pipeline on `connection`. Selectors see the
 * whole project, so `+x` follows refs across connections; models on another connection are
 * then clipped from the result and reported in `clipped`. A list without selectors passes
 * through verbatim. Throws the grammar's own error for a malformed selector or a name that
 * matches no model.
 */
export function resolveModelSelection(
  entries: readonly string[],
  connection: string,
  models: Map<string, DiscoveredModel>
): ModelSelection {
  if (!entries.some(isModelSelector)) return { models: [...entries], clipped: [] };
  const selected = resolveSelection(topologicalNodes(models), entries);
  const kept: string[] = [];
  const clipped: string[] = [];
  for (const name of selected) {
    (models.get(name)?.connection === connection ? kept : clipped).push(name);
  }
  return { models: kept, clipped };
}

/**
 * Check the dbt-style selectors of a pipeline's `models:` list: a malformed selector or a
 * name that matches no model is an error, selector hits on another connection are clipped
 * with a warning, and a list that selects no model on the connection gets the same warning
 * as an empty wildcard.
 */
export function validateModelSelectors(
  pipeline: ResolvedModelPipeline,
  entries: readonly string[],
  models: Map<string, DiscoveredModel>,
  errors: ValidationIssue[],
  warnings: string[]
): void {
  let selection;
  try {
    selection = resolveModelSelection(entries, pipeline.connection, models);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    errors.push({
      path: `dogsled.yml:pipelines.${pipeline.name}.models`,
      message: `model_selector_invalid: ${error.message}`,
    });
    return;
  }
  if (selection.clipped.length > 0) {
    warnings.push(
      `model_selector_clipped: Pipeline "${pipeline.name}" declares connection "${pipeline.connection}", so its models selectors leave out models on other connections: ${selection.clipped.join(', ')}.`
    );
  }
  if (selection.models.length === 0) {
    warnings.push(
      `Pipeline "${pipeline.name}": models selectors matched zero derived models for connection "${pipeline.connection}".`
    );
  }
}
