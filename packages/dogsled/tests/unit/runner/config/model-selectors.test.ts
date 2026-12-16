import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { resolveAllModelPipelines } from '../../../../src/runner/config/loader.js';
import {
  isSelectorToken,
  modelsInDependencyOrder,
  selectPipelineModels,
} from '../../../../src/runner/config/model-selectors.js';
import { validateProjectPipelines } from '../../../../src/runner/config/project-resolver.js';
import { createValidationCatalog } from '../../../../src/validation.js';

import type { DiscoveredModel } from '../../../../src/runner/config/model-discovery.js';

const catalog = createValidationCatalog([]);

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function model(
  connection: string | undefined,
  refs: string[] = [],
  tags?: string[]
): DiscoveredModel {
  return { connection, materialization: 'table', refs, ...(tags ? { tags } : {}) };
}

/** raw -> stg_a, stg_b -> mart; `other` sits on another connection. */
const MODELS = new Map<string, DiscoveredModel>([
  ['mart', model('warehouse', ['stg_b', 'stg_a'], ['daily'])],
  ['stg_b', model('warehouse', ['raw'], ['hourly'])],
  ['stg_a', model('warehouse', ['raw'], ['hourly'])],
  ['raw', model('warehouse')],
  ['other', model('lake', ['raw'])],
]);

describe('models selectors', () => {
  it('tells a selector from a model name', () => {
    expect(['tag:x', '+x', 'x+', '+x+', 'a,b'].map(isSelectorToken)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['x', 'stg_a', 'Daily_Revenue'].map(isSelectorToken)).toEqual([false, false, false]);
  });

  it('orders models by dependency and then by name, whatever the discovery order', () => {
    const forward = modelsInDependencyOrder(MODELS);
    const backward = modelsInDependencyOrder(new Map([...MODELS].reverse()));
    expect(forward).toEqual(['raw', 'other', 'stg_a', 'stg_b', 'mart']);
    expect(backward).toEqual(forward);
  });

  it.each([
    ['a name', ['stg_a'], ['stg_a']],
    ['ancestors', ['+mart'], ['raw', 'stg_a', 'stg_b', 'mart']],
    ['descendants', ['stg_a+'], ['stg_a', 'mart']],
    ['both directions', ['+stg_a+'], ['raw', 'stg_a', 'mart']],
    ['a tag', ['tag:hourly'], ['stg_a', 'stg_b']],
    ['a tag and its descendants', ['tag:hourly+'], ['stg_a', 'stg_b', 'mart']],
    ['the union of two selectors', ['tag:daily', 'raw'], ['raw', 'mart']],
    ['a tag nobody carries', ['tag:nightly'], []],
  ])('selects %s', (_label, selectors, expected) => {
    expect(selectPipelineModels(selectors, 'warehouse', MODELS)).toEqual({
      models: expected,
      clipped: [],
    });
  });

  it('keeps the models of the pipeline connection and names the others', () => {
    expect(selectPipelineModels(['raw+'], 'warehouse', MODELS)).toEqual({
      models: ['raw', 'stg_a', 'stg_b', 'mart'],
      clipped: ['other'],
    });
  });

  it('refuses a model that does not exist and the comma grammar reserves', () => {
    expect(() => selectPipelineModels(['+nope'], 'warehouse', MODELS)).toThrow(
      /No models found matching: nope/
    );
    expect(() => selectPipelineModels(['tag:a,tag:b'], 'warehouse', MODELS)).toThrow(/comma/);
  });
});

function write(root: string, file: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), body);
}

function spec(name: string, ref: string, tags: string[] = []): string {
  const tagLine = tags.length > 0 ? `tags: [${tags.join(', ')}]\n` : '';
  return `spec_version: '0.2'
name: ${name}
type: model
${tagLine}source:
  ref: ${ref}
materialization:
  type: table
`;
}

/** A Project with the models `stg_a`, `stg_b`, `mart` and `lonely`, and the pipelines below. */
function project(pipelines: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-selectors-'));
  tempDirs.push(root);
  write(root, 'models/stg_a.yml', spec('stg_a', 'warehouse.raw', ['hourly']));
  write(root, 'models/stg_b.yml', spec('stg_b', 'warehouse.raw', ['hourly']));
  write(root, 'models/lonely.yml', spec('lonely', 'warehouse.raw'));
  write(
    root,
    'models/mart.yml',
    `${spec('mart', 'stg_a', ['daily'])}joins:\n  - ref: stg_b\n    on: 'true'\n`
  );
  write(
    root,
    'dogsled.yml',
    `destinations:
  warehouse:
    type: duckdb
    db_path: ./data.duckdb
pipelines:
${pipelines}`
  );
  return root;
}

function pipeline(name: string, body: string): string {
  return `  ${name}:
    type: models
    connection: warehouse
${body.includes('start_after') ? '' : '    schedule: daily\n'}${body}`;
}

async function validated(pipelines: string) {
  const root = project(pipelines);
  const result = await validateProjectPipelines({ projectRoot: root, validationCatalog: catalog });
  return { root, result };
}

describe('models selectors in dogsled.yml', () => {
  it('compiles a selector pipeline and passes a plain list through in authored order', async () => {
    const { root, result } = await validated(
      pipeline('hourly', "    models: ['tag:hourly']\n") +
        pipeline('upstream_of_mart', "    models: ['+mart']\n") +
        pipeline('plain', '    models: [stg_b, stg_a]\n')
    );
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;

    const first = resolveAllModelPipelines(result.project.config, root);
    const second = resolveAllModelPipelines(result.project.config, root);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    const byName = Object.fromEntries(first.map((p) => [p.name, p.models]));
    expect(byName['hourly']).toEqual(['stg_a', 'stg_b']);
    expect(byName['upstream_of_mart']).toEqual(['stg_a', 'stg_b', 'mart']);
    expect(byName['plain']).toEqual(['stg_b', 'stg_a']);
  });

  it('reports a selector that names no model as a validation error', async () => {
    const { result } = await validated(pipeline('broken', "    models: ['+nope']\n"));

    expect(result.status).toBe('invalid');
    expect(result.issues.map((issue) => issue.message).join('\n')).toContain(
      'No models found matching: nope'
    );
  });

  it('warns about a selector that selects nothing', async () => {
    const { result } = await validated(pipeline('empty', "    models: ['tag:nightly']\n"));

    expect(result.status).toBe('valid');
    expect(result.warnings.join('\n')).toContain('matched zero derived models');
  });
});

describe('ordering between models pipelines', () => {
  it('only warns when no pipeline uses start_after', async () => {
    const { result } = await validated(
      pipeline('staging', "    models: ['tag:hourly']\n") +
        pipeline('marts', '    models: [mart]\n')
    );

    expect(result.status).toBe('valid');
    expect(result.warnings.filter((w) => w.includes('model_ref_pipeline_unordered'))).toHaveLength(
      1
    );
  });

  it('fails when a pipeline uses start_after and leaves out the pipeline of a ref', async () => {
    const { result } = await validated(
      pipeline('staging', "    models: ['tag:hourly']\n") +
        pipeline('other', '    models: [lonely]\n') +
        pipeline('marts', '    models: [mart]\n    start_after: [other]\n')
    );

    expect(result.status).toBe('invalid');
    expect(result.issues.map((issue) => issue.message).join('\n')).toContain(
      'model_ref_pipeline_unordered'
    );
  });

  it('accepts a pipeline that starts after the pipeline of its refs, directly or not', async () => {
    const direct = await validated(
      pipeline('staging', "    models: ['tag:hourly']\n") +
        pipeline('marts', '    models: [mart]\n    start_after: [staging]\n')
    );
    expect(direct.result.status).toBe('valid');
    expect(direct.result.warnings.join('\n')).not.toContain('model_ref_pipeline_unordered');

    const chained = await validated(
      pipeline('staging', "    models: ['tag:hourly']\n") +
        pipeline('middle', '    models: [lonely]\n    start_after: [staging]\n') +
        pipeline('marts', '    models: [mart]\n    start_after: [middle]\n')
    );
    expect(chained.result.status).toBe('valid');
    expect(chained.result.warnings.join('\n')).not.toContain('model_ref_pipeline_unordered');
  });
});
