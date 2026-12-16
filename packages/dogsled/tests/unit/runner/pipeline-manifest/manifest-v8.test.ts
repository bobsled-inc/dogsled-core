import { describe, expect, it } from 'vitest';

import {
  buildPipelineManifestObject,
  parsePipelineManifest,
  safeParsePipelineManifest,
  type ModelPipelineTemplateInput,
  type PipelineTemplateInput,
  type ValidatedDogsledPipelineManifestV8,
} from '../../../../src/manifest.js';

function extractInput(name: string, overrides: Partial<PipelineTemplateInput> = {}) {
  const input: PipelineTemplateInput = {
    cron: '0 * * * *',
    graphId: `graph_${name}`,
    integration: 'files',
    modelSequence: [],
    pipelineName: name,
    resources: ['a', 'b'],
    runModels: false,
    schedule: 'hourly',
    trigger: 'schedule',
    ...overrides,
  };
  return input;
}

function modelInput(name: string, overrides: Partial<ModelPipelineTemplateInput> = {}) {
  const input: ModelPipelineTemplateInput = {
    pipelineName: name,
    graphId: `graph_${name}`,
    connection: 'warehouse',
    models: ['daily_revenue'],
    modelNodes: [{ name: 'daily_revenue', refs: [] }],
    schedule: 'manual',
    cron: null,
    trigger: 'manual',
    synthetic: false,
    ...overrides,
  };
  return input;
}

function build(extracts: PipelineTemplateInput[], models: ModelPipelineTemplateInput[]) {
  return buildPipelineManifestObject(extracts, models, 'test');
}

/** The same manifest as it was persisted under version 7: no version 8 field, version 7. */
function asVersion7(manifest: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(manifest)) as {
    version: number;
    pipelines: Array<Record<string, unknown>>;
  };
  copy.version = 7;
  for (const pipeline of copy.pipelines) {
    delete pipeline['pack_size'];
    delete pipeline['start_after'];
    const metadata = pipeline['resource_metadata'] as
      Record<string, Record<string, unknown>> | undefined;
    for (const entry of Object.values(metadata ?? {})) delete entry['folder'];
  }
  return copy;
}

describe('pipeline manifest version 8', () => {
  it('carries pack_size, resource folders and start_after, and round-trips', () => {
    const manifest = build(
      [
        extractInput('orders', {
          packSize: 50,
          resourceMetadata: { a: { folder: 'orders' }, b: { folder: 'orders/archive' } },
        }),
      ],
      [modelInput('revenue', { startAfter: ['orders'] })]
    );

    expect(manifest.version).toBe(8);
    expect(manifest.pipelines[0]).toMatchObject({
      pack_size: 50,
      resource_metadata: { a: { folder: 'orders' }, b: { folder: 'orders/archive' } },
    });
    expect(manifest.pipelines[1]).toMatchObject({
      trigger: 'manual',
      schedule: { expression: 'manual', cron: 'manual' },
      start_after: ['orders'],
    });
    expect(parsePipelineManifest(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
  });

  it('leaves the new fields out when they are not authored', () => {
    const manifest = build([extractInput('orders')], [modelInput('revenue', { startAfter: [] })]);

    expect(manifest.pipelines[0]).not.toHaveProperty('pack_size');
    expect(manifest.pipelines[1]).not.toHaveProperty('start_after');
  });

  it('still reads a manifest persisted under version 7', () => {
    const manifest = build(
      [extractInput('orders', { packSize: 50, resourceMetadata: { a: { folder: 'orders' } } })],
      [modelInput('revenue', { startAfter: ['orders'] })]
    );
    const persisted = asVersion7(manifest);

    const result = safeParsePipelineManifest(persisted);

    expect(result.success).toBe(true);
    expect(result.success && result.data.version).toBe(7);
  });

  it.each([
    ['pack_size', 0],
    ['pack_size', 101],
    ['pack_size', 1.5],
  ])('rejects %s of %s', (_field, value) => {
    const manifest = JSON.parse(
      JSON.stringify(build([extractInput('orders', { packSize: 10 })], []))
    ) as {
      pipelines: Array<Record<string, unknown>>;
    };
    manifest.pipelines[0]!['pack_size'] = value;

    expect(safeParsePipelineManifest(manifest).success).toBe(false);
  });

  it('accepts pack_size at both bounds', () => {
    for (const packSize of [1, 100]) {
      expect(() =>
        parsePipelineManifest(build([extractInput('orders', { packSize })], []))
      ).not.toThrow();
    }
  });

  it.each([
    ['pack_size', (p: Record<string, unknown>) => (p['pack_size'] = 10)],
    ['start_after', (p: Record<string, unknown>) => (p['start_after'] = ['orders'])],
  ])('rejects %s under version 7', (_field, apply) => {
    const manifest = asVersion7(build([extractInput('orders')], [modelInput('revenue')])) as {
      pipelines: Array<Record<string, unknown>>;
    };
    apply(manifest.pipelines[_field === 'pack_size' ? 0 : 1]!);

    expect(safeParsePipelineManifest(manifest).success).toBe(false);
  });

  it('rejects a resource folder under version 7', () => {
    const manifest = asVersion7(
      build([extractInput('orders', { resourceMetadata: { a: {} } })], [])
    ) as {
      pipelines: Array<{ resource_metadata: Record<string, Record<string, unknown>> }>;
    };
    manifest.pipelines[0]!.resource_metadata['a']!['folder'] = 'orders';

    expect(safeParsePipelineManifest(manifest).success).toBe(false);
  });
});

describe('the manifest version a build writes', () => {
  it('stays at version 7 until a pipeline uses a version 8 field', () => {
    expect(build([extractInput('orders')], [modelInput('revenue')]).version).toBe(7);
  });

  it('keeps a project whose resources sit in subfolders at version 7, without folders', () => {
    const manifest = build(
      [extractInput('orders', { resourceMetadata: { a: { folder: 'sales' } } })],
      []
    );
    expect(manifest.version).toBe(7);
    const [pipeline] = manifest.pipelines;
    expect(pipeline && 'resource_metadata' in pipeline ? pipeline.resource_metadata : null).toEqual(
      {
        a: {},
      }
    );
    expect(() => parsePipelineManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow();
  });

  it('writes resource folders once a version 8 field is used', () => {
    const manifest = build(
      [extractInput('orders', { packSize: 10, resourceMetadata: { a: { folder: 'sales' } } })],
      []
    );
    const [pipeline] = manifest.pipelines;
    expect(manifest.version).toBe(8);
    expect(pipeline && 'resource_metadata' in pipeline ? pipeline.resource_metadata : null).toEqual(
      {
        a: { folder: 'sales' },
      }
    );
  });

  it.each([
    ['pack_size', () => build([extractInput('orders', { packSize: 10 })], [])],
    [
      'start_after',
      () => build([extractInput('orders')], [modelInput('revenue', { startAfter: ['orders'] })]),
    ],
  ])('writes version 8 for %s', (_field, make) => {
    expect(make().version).toBe(8);
  });
});

describe('the public manifest entry point', () => {
  it('exports the type of a parsed version 8 manifest', () => {
    const manifest = parsePipelineManifest(
      JSON.parse(JSON.stringify(build([extractInput('orders', { packSize: 10 })], [])))
    );
    const v8: ValidatedDogsledPipelineManifestV8 | undefined =
      manifest.version === 8 ? manifest : undefined;
    expect(v8?.version).toBe(8);
  });
});

describe('pipeline manifest start_after validation', () => {
  function issues(manifest: unknown): string[] {
    const result = safeParsePipelineManifest(manifest);
    return result.success ? [] : result.issues.map((issue) => issue.code);
  }

  it('accepts a chain of models pipelines that follow an extract pipeline', () => {
    const manifest = build(
      [extractInput('orders')],
      [
        modelInput('staging', { startAfter: ['orders'] }),
        modelInput('marts', {
          models: ['marts_revenue'],
          modelNodes: [{ name: 'marts_revenue', refs: [] }],
          startAfter: ['staging'],
        }),
      ]
    );

    expect(issues(JSON.parse(JSON.stringify(manifest)))).toEqual([]);
  });

  it('rejects a name that is not in the manifest', () => {
    const manifest = build(
      [extractInput('orders')],
      [modelInput('revenue', { startAfter: ['x'] })]
    );

    expect(issues(manifest)).toEqual(['start_after_unknown_pipeline']);
  });

  it('rejects a pipeline that follows itself', () => {
    const manifest = build([], [modelInput('revenue', { startAfter: ['revenue'] })]);

    expect(issues(manifest)).toEqual(['start_after_self']);
  });

  it('rejects a cycle between models pipelines and names it', () => {
    const manifest = build(
      [],
      [
        modelInput('a', { startAfter: ['c'] }),
        modelInput('b', {
          startAfter: ['a'],
          models: ['m2'],
          modelNodes: [{ name: 'm2', refs: [] }],
        }),
        modelInput('c', {
          startAfter: ['b'],
          models: ['m3'],
          modelNodes: [{ name: 'm3', refs: [] }],
        }),
      ]
    );

    const result = safeParsePipelineManifest(manifest);

    expect(result.success).toBe(false);
    expect(!result.success && result.issues.map((issue) => issue.code)).toEqual([
      'start_after_cycle',
    ]);
    expect(!result.success && result.issues[0]?.message).toContain('a -> c -> b -> a');
  });

  it('rejects a pipeline that follows others but has a cron of its own', () => {
    const manifest = build(
      [extractInput('orders')],
      [
        modelInput('revenue', {
          startAfter: ['orders'],
          schedule: 'hourly',
          cron: '0 * * * *',
          trigger: 'schedule',
        }),
      ]
    );

    expect(issues(manifest)).toEqual(['start_after_requires_manual_trigger']);
  });
});

describe('a long start_after chain', () => {
  it('is validated without recursion, and its cycle is still found', () => {
    const length = 10_000;
    const models = Array.from({ length }, (_, index) =>
      modelInput(`p${index}`, {
        models: [`m${index}`],
        modelNodes: [{ name: `m${index}`, refs: [] }],
        ...(index > 0 ? { startAfter: [`p${index - 1}`] } : {}),
      })
    );

    const chain = JSON.parse(JSON.stringify(build([], models))) as {
      pipelines: Array<Record<string, unknown>>;
    };
    expect(safeParsePipelineManifest(chain).success).toBe(true);

    chain.pipelines[0]!['start_after'] = [`p${length - 1}`];
    const result = safeParsePipelineManifest(chain);

    expect(result.success).toBe(false);
    expect(!result.success && result.issues.map((issue) => issue.code)).toEqual([
      'start_after_cycle',
    ]);
  });
});
