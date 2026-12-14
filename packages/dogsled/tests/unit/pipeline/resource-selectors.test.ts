import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { runProjectPipeline } from '../../../src/pipeline/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// The extractor (it has `--integration`) writes to its stdout; the loader reads its stdin.
function fakeChild(consumesInput: boolean): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  child.stdin = stdin;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  stdin.resume();
  const finish = () => {
    (child.stdout as PassThrough).end();
    (child.stderr as PassThrough).end();
    setImmediate(() => child.emit('close', 0, null));
  };
  if (consumesInput) stdin.on('end', finish);
  else setImmediate(finish);
  return child;
}

function resourceYaml(name: string): string {
  return `spec_version: '1'
type: resource
name: ${name}
integration: files
source:
  kind: copy
  path: incoming/${name}/**/*
replication:
  method: incremental_append
  cursor: { field: last_modified }
`;
}

/**
 * A Project that holds only the files a task needs: the Blueprint and the resource
 * files of the task's own resources. `billing` selects a folder this copy lacks.
 */
function makeTaskProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-selector-run-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'integrations'));
  fs.mkdirSync(path.join(root, 'resources/files/orders'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'integrations/files.yml'),
    `spec_version: '1'
type: integration
name: files
source_type: local
connection:
  base_directory: data
auth:
  type: none
`
  );
  fs.writeFileSync(path.join(root, 'resources/files/orders/refunds.yml'), resourceYaml('refunds'));
  fs.writeFileSync(
    path.join(root, 'dogsled.yml'),
    `destinations:
  landing:
    type: s3
    bucket: example-bucket
    prefix: landing/
    format: parquet
pipelines:
  orders:
    schedule: manual
    source: files
    destination: landing
    resources: ['orders/*']
  billing:
    schedule: manual
    source: files
    destination: landing
    resources: ['billing/**']
`
  );
  return root;
}

describe('running a node of a pipeline that selects a folder', () => {
  it('runs exactly the named resources from a Project holding only their files', async () => {
    const spawned: string[][] = [];

    const result = await runProjectPipeline(
      {
        projectRoot: makeTaskProject(),
        pipelineName: 'orders',
        resources: ['refunds'],
        quiet: true,
      },
      {
        spawn: (_command, args) => {
          spawned.push([...args]);
          return fakeChild(!args.includes('--integration'));
        },
      }
    );

    expect(result).toMatchObject({ exitCode: 0, resources: ['refunds'] });
    expect(spawned.length).toBeGreaterThan(0);
  });

  it('hands the extractor the declared name of a resource named by its path', async () => {
    const spawned: string[][] = [];

    const result = await runProjectPipeline(
      {
        projectRoot: makeTaskProject(),
        pipelineName: 'orders',
        resources: ['orders/refunds'],
        quiet: true,
      },
      {
        spawn: (_command, args) => {
          spawned.push([...args]);
          return fakeChild(!args.includes('--integration'));
        },
      }
    );

    expect(result).toMatchObject({ exitCode: 0, resources: ['refunds'] });
    const extractorArgs = spawned.find((args) => args.includes('--integration'))!;
    expect(extractorArgs).toContain('refunds');
    expect(extractorArgs).not.toContain('orders/refunds');
  });

  it('refuses a resource named twice, by its declared name and by its path', async () => {
    await expect(
      runProjectPipeline(
        {
          projectRoot: makeTaskProject(),
          pipelineName: 'orders',
          resources: ['refunds', 'orders/refunds'],
          quiet: true,
        },
        { spawn: () => fakeChild(true) }
      )
    ).rejects.toThrow(/Duplicate resources resolve to the same extractor stream/);
  });

  it('refuses a resource of another folder, as an explicit list does', async () => {
    const root = makeTaskProject();
    fs.mkdirSync(path.join(root, 'resources/files/hr'), { recursive: true });
    fs.writeFileSync(path.join(root, 'resources/files/hr/salaries.yml'), resourceYaml('salaries'));
    const spawn = () => fakeChild(true);

    for (const name of ['salaries', 'hr/salaries']) {
      await expect(
        runProjectPipeline(
          { projectRoot: root, pipelineName: 'orders', resources: [name], quiet: true },
          { spawn }
        )
      ).rejects.toThrow(
        /resource_not_selected: Resource ".*salaries" is not selected by pipeline "orders"/
      );
    }
  });

  it('does not expand the selector for a task: a name no selector covers is refused', async () => {
    await expect(
      runProjectPipeline(
        {
          projectRoot: makeTaskProject(),
          pipelineName: 'orders',
          resources: ['invoices'],
          quiet: true,
        },
        { spawn: () => fakeChild(true) }
      )
    ).rejects.toThrow(
      /resource_not_selected: Resource "invoices" is not selected by pipeline "orders"/
    );
  });

  it('expands the selector for a run that names no resources', async () => {
    const spawned: string[][] = [];

    const result = await runProjectPipeline(
      { projectRoot: makeTaskProject(), pipelineName: 'orders', quiet: true },
      {
        spawn: (_command, args) => {
          spawned.push([...args]);
          return fakeChild(true);
        },
      }
    ).catch((error: unknown) => error);

    // The Blueprint as a whole is invalid here: `billing` selects a folder that holds nothing.
    expect(String(result)).toMatch(/resource_selector_empty: Selector "billing\/\*\*"/);
    expect(spawned).toEqual([]);
  });
});
