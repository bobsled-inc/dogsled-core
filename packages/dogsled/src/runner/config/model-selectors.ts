/**
 * dbt-style selectors in a `type: models` pipeline's `models:` list.
 *
 * A pipeline is a saved selection: `models: ['tag:hourly']` or `models: ['+revenue']`.
 * The grammar and the resolution are the ones `model run` uses, from
 * `@bobsled-inc/model-spec/selection`, so a pipeline and the same selector on the
 * command line pick the same models. A list of plain names is not a selection: it passes
 * through verbatim, in the authored order, exactly as before.
 */

import { resolveSelection, type SelectableNode } from '@bobsled-inc/model-spec/selection';

import type { DiscoveredModel } from './model-discovery.js';

/** A `models:` entry that is more than a model name: `tag:x`, `+x`, `x+` or a comma. */
export function isSelectorToken(entry: string): boolean {
  const token = entry.trim();
  return (
    token.startsWith('+') || token.endsWith('+') || token.startsWith('tag:') || token.includes(',')
  );
}

export function usesSelectors(models: '*' | readonly string[]): boolean {
  return models !== '*' && models.some(isSelectorToken);
}

/**
 * Every discovered model in dependency order: a model comes after the models it refs,
 * and models with no order between them come in name order, so the result does not
 * depend on how the filesystem was walked. A cycle is not reported here; its models
 * are appended in name order.
 */
export function modelsInDependencyOrder(models: ReadonlyMap<string, DiscoveredModel>): string[] {
  const byCanonical = new Map<string, string>();
  for (const name of models.keys()) byCanonical.set(name.toLowerCase(), name);

  const pending = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const [name, meta] of models) {
    const self = name.toLowerCase();
    const parents = new Set(
      (meta.refs ?? [])
        .map((ref) => ref.toLowerCase())
        .filter((ref) => ref !== self && byCanonical.has(ref))
    );
    pending.set(self, parents.size);
    for (const parent of parents) children.set(parent, [...(children.get(parent) ?? []), self]);
  }

  const ready = [...pending].filter(([, count]) => count === 0).map(([name]) => name);
  const ordered: string[] = [];
  while (ready.length > 0) {
    ready.sort();
    const next = ready.shift() as string;
    ordered.push(next);
    for (const child of children.get(next) ?? []) {
      const left = (pending.get(child) ?? 0) - 1;
      pending.set(child, left);
      if (left === 0) ready.push(child);
    }
  }
  const placed = new Set(ordered);
  const cyclic = [...pending.keys()].filter((name) => !placed.has(name)).sort();
  return [...ordered, ...cyclic].map((canonical) => byCanonical.get(canonical) as string);
}

export interface PipelineSelection {
  /** The selected models of the pipeline's connection, in dependency order. */
  models: string[];
  /** Selected models on another connection, which the pipeline cannot run. */
  clipped: string[];
}

/**
 * Resolve the selectors of one models pipeline against every model of the project. The
 * result keeps the models on the pipeline's connection; the others are named in
 * `clipped`. A selector that names no model, or that is malformed, throws a
 * `CommandError`; a tag nobody carries selects nothing.
 */
export function selectPipelineModels(
  selectors: readonly string[],
  connection: string,
  discovered: ReadonlyMap<string, DiscoveredModel>
): PipelineSelection {
  const nodes: SelectableNode[] = modelsInDependencyOrder(discovered).map((name) => {
    const meta = discovered.get(name);
    return { name, refs: meta?.refs ?? [], ...(meta?.tags ? { tags: meta.tags } : {}) };
  });
  const selected = resolveSelection(nodes, selectors);
  const models: string[] = [];
  const clipped: string[] = [];
  for (const name of selected) {
    (discovered.get(name)?.connection === connection ? models : clipped).push(name);
  }
  return { models, clipped };
}
