import { parseToCron } from '../schedule/parser.js';

import { isModelsPipelineConfig, pipelineTriggerFor } from './schema.js';

import type { DogsledConfig, PipelineTrigger } from './schema.js';

export interface ResolvedModelPipeline {
  name: string;
  description?: string;
  schedule: string;
  /**
   * POSIX cron expression for the resolved `schedule`, or `null` when the
   * pipeline opts out of automatic firing via `schedule: manual`.
   */
  cron: string | null;
  trigger: PipelineTrigger;
  connection: string;
  models: '*' | string[];
  /**
   * Authored `start_after`: the pipelines whose completed runs start this one, or `'*'` for
   * every scheduled extract pipeline. Such a pipeline has `trigger: 'manual'` and no cron.
   */
  startAfter?: '*' | string[];
  enabled: boolean;
  /**
   * Pipeline-level Snowflake warehouse selector. References one of the
   * `connection`'s declared `warehouses` by stable ID. Validated by
   * {@link validateModelWarehouseSelections}; runtime plumbing forwards the
   * resolved warehouse to the Snowflake session via the runner context.
   *
   * v5 manifests preserve this as execution metadata for a programmatic host.
   */
  warehouse?: string;
}

export function resolveModelPipelines(config: DogsledConfig): ResolvedModelPipeline[] {
  const result: ResolvedModelPipeline[] = [];
  for (const [name, entry] of Object.entries(config.pipelines)) {
    if (!isModelsPipelineConfig(entry)) continue;
    const trigger = pipelineTriggerFor(entry.schedule);
    result.push({
      name,
      description: entry.description,
      schedule: entry.schedule,
      cron: trigger === 'manual' ? null : parseToCron(entry.schedule),
      trigger,
      connection: entry.connection,
      models: entry.models,
      ...(entry.start_after !== undefined ? { startAfter: entry.start_after } : {}),
      enabled: entry.enabled ?? true,
      warehouse: entry.warehouse,
    });
  }
  return result;
}
