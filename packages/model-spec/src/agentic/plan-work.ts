import { assignmentLimits } from './limits.js';
/** Pure construction of durable plan assignments from saved inputs and accepted work. */
import { AgentAssignmentSchema } from './assignment.js';
import type { AgentAssignment } from './assignment.js';
import { AGENTIC_MAX_ROWS, createAgenticRowSchema, boundedAgenticRows } from './rows.js';
import { AgenticStateError } from './state-errors.js';
import type { AgenticStoreLimits } from './store-limits.js';
import type { AgenticColumn } from './model.js';
import type { ResolvedAgenticModel } from './resolve.js';
import type { AgenticRunSnapshot } from './state.js';
import { digestAgenticState } from './state.js';
import {
  agenticStepRefs,
  fields,
  stepGroups,
  upstreamLoss,
  type PlanDefinition,
  type Row,
} from './plan-groups.js';
export {
  agenticDroppedKeys,
  agenticStepRefs,
  type PlanDefinition,
  type PreparedPlanInput,
} from './plan-groups.js';
import type { PreparedPlanInput } from './plan-groups.js';

export function agenticPlanSourceAliases(resolved: ResolvedAgenticModel): string[] {
  return [
    ...new Set(
      resolved.steps
        .flatMap(({ step }) => agenticStepRefs(step))
        .filter((ref) => Object.hasOwn(resolved.model.sources, ref))
    ),
  ];
}
export function planInputColumns(resolved: ResolvedAgenticModel, alias: string): AgenticColumn[] {
  const step = resolved.steps.find((item) => agenticStepRefs(item.step).includes(alias));
  if (!step) throw new Error('Plan input is not declared');
  return step.input_schemas?.[alias] ?? step.input_columns;
}
/** `limits` is what the run's store holds: a batch is bounded by it, as preparation was. */
export function validateAgenticPlanInputs(
  resolved: ResolvedAgenticModel,
  inputs: Record<string, PreparedPlanInput>,
  limits: Pick<AgenticStoreLimits, 'maxRows' | 'maxBatchBytes'>
): void {
  const aliases = agenticPlanSourceAliases(resolved);
  if (digestAgenticState(Object.keys(inputs).sort()) !== digestAgenticState(aliases.sort())) {
    throw new Error('Plan input set differs from declared inputs');
  }
  for (const alias of aliases) {
    const input = inputs[alias]!;
    const columns = planInputColumns(resolved, alias);
    if (
      input.ref !== resolved.model.sources[alias]!.ref ||
      digestAgenticState(input.columns) !== digestAgenticState(columns)
    ) {
      throw new Error('Plan input schema differs from declared input');
    }
    boundedAgenticRows(input.rows, `Agentic input "${input.ref}"`, limits);
    const schema = createAgenticRowSchema(columns);
    for (const row of input.rows) schema.parse(row);
    for (const { step } of resolved.steps) {
      // One assignment holds at most AGENTIC_MAX_ROWS rows of an input. A run can hold more,
      // so a group too large for one assignment fails here, before any spend.
      if (agenticStepRefs(step).includes(alias)) {
        const { group_by } = 'map' in step ? step.map : step.reduce;
        const sizes = new Map<string, number>();
        for (const row of input.rows) {
          const group = digestAgenticState(fields(row as Row, group_by));
          const size = (sizes.get(group) ?? 0) + 1;
          sizes.set(group, size);
          if (size > AGENTIC_MAX_ROWS) {
            throw new AgenticStateError('limit', {
              reason: 'group_too_large',
              message: `Step "${step.id}" groups more than ${AGENTIC_MAX_ROWS.toLocaleString('en-US')} rows of "${input.ref}" into one assignment.`,
              hint: 'Group by a key with smaller groups, or process fewer input rows per run.',
            });
          }
        }
      }
      if (!step.classification || !('map' in step) || step.source.ref !== alias) continue;
      const groups = input.rows.map((row) =>
        digestAgenticState(fields(row as Row, step.map.group_by))
      );
      if (new Set(groups).size !== groups.length) {
        throw new Error('Classification requires one prepared row per group');
      }
    }
  }
}
export function buildAgenticStepAssignments(
  run: AgenticRunSnapshot,
  stepIndex: number
): AgentAssignment[] {
  const definition = run.definition as unknown as PlanDefinition;
  const { resolved } = definition;
  const current = resolved.steps[stepIndex];
  if (!current) throw new Error('Plan step is missing');
  const step = current.step;
  const grouping = 'map' in step ? step.map : step.reduce;
  const keys = resolved.model.materialization.keys;
  const { byInput, allGroups } = stepGroups(
    run,
    stepIndex,
    upstreamLoss(run, stepIndex, new Map())
  );
  return allGroups.map((id, index) => {
    const primary = byInput[0]!;
    const group = primary.groups.get(id);
    if (!group) throw new Error('Required reduce group is missing');
    const keyDigest = digestAgenticState(group.keys.map(digestAgenticState).sort());
    const inputs = Object.fromEntries(
      byInput.map((input) => {
        const part = input.groups.get(id);
        if (!part || digestAgenticState(part.keys.map(digestAgenticState).sort()) !== keyDigest) {
          throw new Error('Required reduce input has missing processed keys');
        }
        return [
          input.ref,
          {
            ref: input.data.ref,
            retrieved_at: input.data.retrieved_at,
            columns: input.data.columns,
            rows: part.rows,
            complete: true,
            processed_keys: part.keys,
          },
        ];
      })
    );
    const bundle = inputs[primary.ref]!;
    const grain = resolved.model.grain.every((name) =>
      step.columns.some((column) => column.name === name)
    )
      ? resolved.model.grain
      : [...new Set([...grouping.group_by, ...keys])];
    return AgentAssignmentSchema.parse({
      contract_version: 2,
      model_name: resolved.model.name,
      run_id: run.key.id,
      step_id: step.id,
      shard_id: `${step.id}:${index}`,
      attempt_id: `${run.key.id}:${step.id}:${index}:template`,
      definition_ref: `state:${run.key.id}`,
      input_snapshot_ref: `state:${run.key.id}:${step.id}:input`,
      mode: step.execution.mode,
      ...(step.execution.tools ? { allowed_tools: step.execution.tools } : {}),
      ...(step.classification ? { classification: step.classification } : {}),
      instructions: step.instructions,
      skills: [],
      profile: current.profile,
      input: {
        ref: bundle.ref,
        retrieved_at: bundle.retrieved_at,
        columns: bundle.columns,
        rows: bundle.rows,
      },
      ...('reduce' in step ? { inputs } : {}),
      group_key: group.key,
      processed_keys: group.keys,
      output: { columns: step.columns, grain, replacement_keys: keys },
      limits: {
        ...assignmentLimits(
          definition.resolved.model,
          step,
          definition.tokensPerAssignment,
          run.accounting ?? 'reservation'
        ),
        started_at: run.started_at,
        deadline_at: run.deadline_at,
      },
      allowed_sources: current.allowed_sources.map((alias) => resolved.model.sources[alias]!.ref),
    });
  });
}
