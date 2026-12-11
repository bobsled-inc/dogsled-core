import { describe, it, expect, vi } from 'vitest';
import { executeAgenticRun } from '../../../src/agentic/run.js';
import {
  classificationRunFixture as fixture,
  MemoryStateStore,
  novaMicroProfile as novaMicro,
  runFixture,
} from './state-fixture.js';
import {
  AgentAssignmentSchema,
  agentAssignmentSchemaFor,
} from '../../../src/agentic/assignment.js';
import { assignment } from './fixtures.js';

const optIn = { allowNovaMicroClassification: true };

function classificationAssignment() {
  const a = assignment();
  return {
    ...a,
    classification: { choices: { yes: 'Yes', no: 'No' } },
    profile: {
      name: 'review',
      connection: {
        provider: 'typesafe',
        model: 'jev-latest',
        api_key: '$KEY',
        auth_env_vars: ['KEY'],
      },
    },
    output: {
      ...a.output,
      columns: [
        a.output.columns[0],
        { name: 'choice', type: 'string', nullable: false },
        { name: 'confidence', type: 'number', nullable: false },
      ],
    },
  };
}

describe('classification contract', () => {
  it('resolves a single classification with the existing profile contract', () => {
    expect(fixture().context().resolved.steps[0]!.step.classification?.choices.same).toBe(
      'Same place'
    );
  });
  it('requires an explicit host opt-in for a Nova Micro classifier', () => {
    const f = fixture();
    f.host.platform.models.review = novaMicro;
    expect(() => f.context()).toThrow('classification requires a TypeSafe profile');
  });

  it.each([
    { provider: 'ai-gateway', model: 'amazon/nova-lite' },
    { provider: 'openrouter', model: 'amazon/nova-micro' },
  ])('does not extend the classification opt-in to $provider $model', (candidate) => {
    const f = fixture();
    f.host.allowNovaMicroClassification = true;
    f.host.platform.models.review = { ...novaMicro, ...candidate };
    expect(() => f.context()).toThrow('classification requires a TypeSafe profile');
  });

  it.each(['agent_loop', 'skills', 'column', 'choices', 'collision', 'provider'])(
    'rejects unsupported %s',
    (kind) => {
      const f = fixture();
      const step = f.model.plan.steps[0]!;
      if (kind === 'agent_loop') step.execution.mode = 'agent_loop';
      if (kind === 'skills') step.skills = ['skill'];
      if (kind === 'column') step.columns.pop();
      if (kind === 'choices') step.classification!.choices = { only: 'One' };
      if (kind === 'collision') step.columns[0]!.name = 'choice';
      if (kind === 'provider') {
        f.host.platform.models.review = {
          provider: 'openai',
          model: 'x',
          api_key: '$KEY',
          auth_env_vars: ['KEY'],
        };
      }
      expect(() => f.context()).toThrow();
    }
  );
  it('rejects multiple rows at the assignment boundary', () => {
    const data = classificationAssignment();
    expect(AgentAssignmentSchema.safeParse(data).success).toBe(true);
    data.input.rows.push({ pair_id: 'pair-1' });
    expect(AgentAssignmentSchema.safeParse(data).success).toBe(false);
  });

  it('requires a classification step when opting in to Nova Micro classification', () => {
    const f = runFixture(1);
    f.host.platform.models.review = novaMicro;
    const work = { ...assignment(), profile: { name: 'review', connection: novaMicro } };
    expect(f.context().resolved.steps[0]!.profile.connection.model).toBe(novaMicro.model);
    expect(AgentAssignmentSchema.parse(work).classification).toBeUndefined();
    f.host.allowNovaMicroClassification = true;
    const message = 'Nova Micro classification profiles require a classification step';
    expect(() => f.context()).toThrow(message);
    expect(() => agentAssignmentSchemaFor(optIn).parse(work)).toThrow(message);
  });

  it.each([{ dimension: 256 }, { cost_budget_usd: 1 }])(
    'reports Nova Micro budget errors at resolution and assignment validation for %j',
    (budget) => {
      const connection = { ...novaMicro, ...budget };
      const f = fixture();
      f.host.allowNovaMicroClassification = true;
      f.host.platform.models.review = connection;
      expect(() => f.context()).toThrow(
        'Nova Micro classification does not support dimension or dollar budgets; use model token limits'
      );
      const work = { ...classificationAssignment(), profile: { name: 'review', connection } };
      expect(() => agentAssignmentSchemaFor(optIn).parse(work)).toThrow(
        'Nova Micro classification requires model token limits instead of profile budgets'
      );
    }
  );

  it('requires an exact host-approved gateway model at resolution and assignment validation', () => {
    const model = 'example/classifier';
    const connection = { ...novaMicro, model };
    const f = fixture();
    f.host.platform.models.review = connection;
    const work = { ...classificationAssignment(), profile: { name: 'review', connection } };
    expect(() => f.context()).toThrow('classification requires a TypeSafe profile');
    expect(AgentAssignmentSchema.safeParse(work).success).toBe(false);
    f.host.additionalClassificationModels = ['example/other-classifier'];
    expect(() => f.context()).toThrow('classification requires a TypeSafe profile');
    expect(agentAssignmentSchemaFor(f.host).safeParse(work).success).toBe(false);
    f.host.additionalClassificationModels = [model];
    expect(f.context().resolved.steps[0]!.profile.connection.model).toBe(model);
    expect(agentAssignmentSchemaFor(f.host).parse(work)).toEqual(work);
  });

  it('accepts a Nova Micro classification assignment only with a trusted host opt-in', () => {
    const work = {
      ...classificationAssignment(),
      profile: { name: 'review', connection: novaMicro },
    };
    expect(() => AgentAssignmentSchema.parse(work)).toThrow(
      'TypeSafe classification profile mismatch'
    );
    expect(() =>
      agentAssignmentSchemaFor({ allowNovaMicroClassification: false }).parse(work)
    ).toThrow('TypeSafe classification profile mismatch');
    expect(agentAssignmentSchemaFor(optIn).parse(work)).toEqual(work);
  });
});

it.each(['jev-latest', 'amazon/nova-micro', 'example/classifier'])(
  'preserves the %s classifier and choices through dispatch and checkpoint resume',
  async (classifier) => {
    const f = fixture();
    f.host.allowNovaMicroClassification = true;
    if (classifier !== 'jev-latest') {
      f.host.platform.models.review = { ...novaMicro, model: classifier };
    }
    if (classifier === 'example/classifier') {
      f.host.additionalClassificationModels = [classifier];
    }
    const stateStore = new MemoryStateStore();
    const execute = vi.spyOn(f.host, 'executeAgent');
    await executeAgenticRun(f.host, f.context(), {
      run: { id: 'classification', mode: 'start' },
      stateStore,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0].assignment).toMatchObject({
      profile: { connection: { model: classifier } },
      classification: { choices: { same: 'Same place', different: 'Different places' } },
    });
    await executeAgenticRun(f.host, f.context(), {
      run: { id: 'classification', mode: 'resume' },
      stateStore,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    if (classifier !== 'jev-latest') {
      const context = f.context();
      f.host.allowNovaMicroClassification = false;
      f.host.additionalClassificationModels = ['example/other-classifier'];
      await expect(
        executeAgenticRun(f.host, context, {
          run: { id: 'classification', mode: 'resume' },
          stateStore,
        })
      ).rejects.toMatchObject({ code: 'corrupt', reason: 'invalid_checkpoint' });
      expect(execute).toHaveBeenCalledTimes(1);
      f.host.allowNovaMicroClassification = true;
      if (classifier === 'example/classifier') {
        f.host.additionalClassificationModels = [classifier];
      }
    }
    f.host.prepare = async () => [{ pair_id: 'p0' }, { pair_id: 'p0' }];
    await expect(
      executeAgenticRun(f.host, f.context(), {
        run: { id: 'duplicate', mode: 'start' },
        stateStore,
      })
    ).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
  }
);

it('seals and resumes a two-step plan with Nova Micro only for an opted-in host', async () => {
  const f = fixture();
  const classify = f.model.plan.steps[0]!;
  f.host.platform.models.confirmation = f.host.platform.models.review;
  f.host.platform.models.review = novaMicro;
  f.model.plan.steps.push({
    id: 'confirm',
    source: { ref: classify.id },
    map: { over: classify.id, group_by: ['pair_id'] },
    llm: { profile: 'confirmation' },
    execution: { mode: 'llm_call' },
    instructions: 'Confirm the classification.',
    classification: classify.classification,
    columns: classify.columns,
  });
  f.model.output.from = 'confirm';

  expect(() => f.context()).toThrow('classification requires a TypeSafe profile');
  f.host.allowNovaMicroClassification = true;
  const context = f.context();
  const stateStore = new MemoryStateStore();
  const run = { id: 'classification-plan', mode: 'start' as const };
  const execute = vi.spyOn(f.host, 'executeAgent');

  await executeAgenticRun(f.host, context, { run, stateStore });
  const [snapshot] = stateStore.runs.values();
  expect(snapshot?.sealed_steps?.map(({ id }) => id)).toEqual([classify.id, 'confirm']);
  expect(
    execute.mock.calls.map(([request]) => request.assignment.profile.connection.model)
  ).toEqual(['amazon/nova-micro', 'jev-latest']);

  const resume = { ...run, mode: 'resume' as const };
  await expect(
    executeAgenticRun(f.host, context, { run: resume, stateStore })
  ).resolves.toMatchObject({ status: 'execution_complete', reusedCompletion: true });
  f.host.allowNovaMicroClassification = false;
  await expect(
    executeAgenticRun(f.host, context, { run: resume, stateStore })
  ).rejects.toMatchObject({ code: 'corrupt', reason: 'invalid_checkpoint' });
  expect(execute).toHaveBeenCalledTimes(2);
});
