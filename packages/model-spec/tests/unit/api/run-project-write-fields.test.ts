/**
 * Every integration result `runProject` builds carries `schemaStatements` and
 * `unknownWrites`, on every exit path, so `listPlannedWrites` never has to
 * fall back to its missing-field entries for a Core-built result.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { CustomRunnerRegistry } from '@bobsled-inc/connections';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listPlannedWrites, runProject } from '../../../src/api/index.js';

import type { RunProjectOptions, RunProjectResult } from '../../../src/api/index.js';

let projectDir = '';

/** Models on all three integrations; `idle` has only an ephemeral one. */
const ALL = ['m_table', 'm_idle', 'm_mart'];

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'run-project-write-fields-'));
  const files: Record<string, string> = {
    'integrations/wh.yml': integration('wh', 'analytics'),
    'integrations/idle.yml': integration('idle', 'idle'),
    'integrations/mart.yml': integration('mart', 'mart'),
    'sources/raw_orders.yml': `spec_version: '0.2'
name: raw_orders
type: source
source_type: warehouse_table
connection: wh
table: raw.orders
schema:
  columns:
    - { name: order_id, type: integer, primary_key: true }
`,
    'sources/idle_orders.yml': `spec_version: '0.2'
name: idle_orders
type: source
source_type: warehouse_table
connection: idle
table: raw.orders
schema:
  columns:
    - { name: order_id, type: integer, primary_key: true }
`,
    // Only an ephemeral model: the integration is selected but runs nothing.
    'models/m_idle.yml': model('m_idle', 'type: ephemeral').replace(
      /wh\.raw_orders/g,
      'idle.idle_orders'
    ),
    'sources/mart_orders.yml': `spec_version: '0.2'
name: mart_orders
type: source
source_type: warehouse_table
connection: mart
table: raw.orders
schema:
  columns:
    - { name: order_id, type: integer, primary_key: true }
`,
    'models/m_mart.yml': model('m_mart', 'type: table').replace(
      /wh\.raw_orders/g,
      'mart.mart_orders'
    ),
    'models/m_table.yml': model('m_table', 'type: table'),
    'models/m_eph.yml': model('m_eph', 'type: ephemeral'),
    'models/m_published.yml': model('m_published', 'type: table', 'publish: mart\n'),
  };
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(projectDir, file)), { recursive: true });
    await fs.writeFile(path.join(projectDir, file), content, 'utf-8');
  }
});

afterEach(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

function integration(name: string, dataset: string): string {
  return `spec_version: '1'
type: integration
name: ${name}
source_type: bigquery
connection:
  project_id: demo-project
  dataset: ${dataset}
auth:
  type: adc
`;
}

function model(name: string, materialization: string, extra = ''): string {
  return `spec_version: '0.2'
name: ${name}
type: model
description: ${name}.
grain: order_id
source:
  ref: wh.raw_orders
columns:
  - { name: order_id, expr: wh.raw_orders.order_id, type: integer, primary_key: true }
${extra}materialization:
  ${materialization}
`;
}

interface Warehouse {
  /** Called when the runner is opened. */
  onOpen?: () => void;
  run?: (sql: string) => Promise<unknown>;
  dryRunError?: Error;
}

function runners(warehouse: Warehouse): CustomRunnerRegistry {
  const registry = new CustomRunnerRegistry();
  registry.register('bigquery', 'adc', async () => {
    warehouse.onOpen?.();
    return {
      run: warehouse.run ?? (async () => ({})),
      dryRun: async () => {
        if (warehouse.dryRunError) throw warehouse.dryRunError;
      },
      query: async () => [{ column_name: 'order_id' }],
    };
  });
  return registry;
}

async function run(opts: RunProjectOptions): Promise<RunProjectResult> {
  return runProject(projectDir, { state: { models: {} }, ...opts });
}

/** Every result carries both fields, so none needs the missing-field fallback. */
function expectWriteFields(result: RunProjectResult): void {
  expect(result.byIntegration.length).toBeGreaterThan(0);
  for (const group of result.byIntegration) {
    expect(Array.isArray(group.schemaStatements), group.handle).toBe(true);
    expect(Array.isArray(group.unknownWrites), group.handle).toBe(true);
    expect(
      listPlannedWrites(group).unknown.filter((entry) => entry.modelName === undefined),
      group.handle
    ).toEqual([]);
  }
}

function errorOf(result: RunProjectResult, handle: string): string | undefined {
  return result.byIntegration.find((group) => group.handle === handle)?.error;
}

describe('runProject write fields on every exit path', () => {
  it('dry run', async () => {
    const result = await run({ dryRun: true, models: ['m_table'] });
    expectWriteFields(result);
  });

  it('nothing to run', async () => {
    const result = await run({ models: ['m_eph'], customRunners: runners({}) });
    expect(result.byIntegration.every((group) => group.statements.length === 0)).toBe(true);
    expectWriteFields(result);
  });

  it('success, with an integration that has nothing to run', async () => {
    const result = await run({ models: ALL, customRunners: runners({}) });
    expect(result.ok).toBe(true);
    expect(result.byIntegration.find((group) => group.handle === 'idle')?.statements).toEqual([]);
    expect(result.byIntegration.map((group) => group.handle).sort()).toEqual([
      'idle',
      'mart',
      'wh',
    ]);
    expectWriteFields(result);
  });

  it('runner dispatch failure', async () => {
    const result = await run({
      models: ['m_table'],
      customRunners: runners({
        onOpen: () => {
          throw new Error('no runner');
        },
      }),
    });
    expect(errorOf(result, 'wh')).toMatch(/^runner dispatch failed/);
    expectWriteFields(result);
  });

  it('BigQuery preflight failure', async () => {
    const result = await run({
      models: ['m_table'],
      customRunners: runners({ dryRunError: new Error('Syntax error') }),
    });
    expect(errorOf(result, 'wh')).toMatch(/failed BigQuery preflight/);
    expectWriteFields(result);
  });

  it('error thrown during the integration', async () => {
    const result = await run({
      models: ['m_published'],
      customRunners: runners({}),
      crossWarehousePublisher: async () => {
        throw new Error('publisher down');
      },
    });
    expect(errorOf(result, 'mart')).toBe('publisher down');
    expectWriteFields(result);
  });

  it('cancelled while the integration starts, and integrations never reached', async () => {
    const controller = new AbortController();
    const result = await run({
      models: ALL,
      signal: controller.signal,
      customRunners: runners({ onOpen: () => controller.abort() }),
    });
    expect(result.cancelled).toBe(true);
    // `mart` is cancelled while it starts; `wh`, after it, is never reached.
    for (const handle of ['mart', 'wh']) {
      const group = result.byIntegration.find((entry) => entry.handle === handle);
      expect(
        group?.executionResults?.map((entry) => entry.status),
        handle
      ).toEqual(['cancelled']);
    }
    expectWriteFields(result);
  });

  it('cancelled during execution', async () => {
    const controller = new AbortController();
    const result = await run({
      models: ['m_table'],
      signal: controller.signal,
      customRunners: runners({
        run: async () => {
          controller.abort();
          return {};
        },
      }),
    });
    expect(result.cancelled).toBe(true);
    expectWriteFields(result);
  });

  it('runs a model in an ambiguous BigQuery namespace, with unknown writes', async () => {
    await fs.writeFile(
      path.join(projectDir, 'integrations', 'wh.yml'),
      integration('wh', 'other_proj.analytics.extra'),
      'utf-8'
    );
    const sent: string[] = [];
    const result = await run({
      models: ['m_table'],
      customRunners: runners({
        run: async (sql: string) => {
          sent.push(sql);
          return {};
        },
      }),
    });
    expect(result.ok).toBe(true);
    expect(sent).toEqual([
      'CREATE SCHEMA IF NOT EXISTS `other_proj.analytics.extra`',
      expect.stringMatching(
        /^CREATE OR REPLACE TABLE `other_proj\.analytics\.extra`\.`m_table` AS/
      ),
    ]);
    expectWriteFields(result);
    const group = result.byIntegration.find((entry) => entry.handle === 'wh')!;
    expect(listPlannedWrites(group).targets).toEqual([]);
  });
});
