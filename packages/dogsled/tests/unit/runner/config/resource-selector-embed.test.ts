import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createValidationCatalog,
  type ValidationCatalogSourceSnapshot,
} from '../../../../src/validation.js';
import { validateProjectPipelines } from '../../../../src/runner/config/project-resolver.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function documentResource(name: string): string {
  return `spec_version: '1'
type: resource
name: ${name}
integration: files
source:
  path: ${name}/*.md
  format: document
replication:
  method: full_refresh
output:
  document_id: { type: string }
`;
}

function jsonlResource(name: string): string {
  return `spec_version: '1'
type: resource
name: ${name}
integration: files
source:
  path: ${name}/*.jsonl
  format: jsonl
replication:
  method: full_refresh
output:
  body: { type: string, embedding_candidate: true }
`;
}

// The validation catalog's view of the `files` source, which holds no resources of its own.
const filesSource = {
  name: 'files',
  auth_setup: [],
  transports: ['rest'],
  default_transport: 'rest',
  resources: [],
} satisfies ValidationCatalogSourceSnapshot;

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-selector-embed-'));
  tempDirs.push(root);
  const write = (file: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  };
  write(
    'integrations/files.yml',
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
  write('resources/files/docs/handbook.yml', documentResource('handbook'));
  write('resources/files/docs/faq.yml', documentResource('faq'));
  write(
    'dogsled.yml',
    `destinations:
  local:
    type: duckdb
    db_path: ./out.duckdb
pipelines:
  documents:
    schedule: manual
    source: files
    destination: local
    resources: ['docs/*']
    embed:
      provider: openai
      model: text-embedding-3-small
      api_key: $OPENAI_API_KEY
      streams: { handbook: [{ field: text }], faq: [{ field: text }] }
`
  );
  return root;
}

describe('a pipeline that selects a folder and embeds its resources', () => {
  it('validates every embedded stream when the whole Project is validated', async () => {
    const result = await validateProjectPipelines({ projectRoot: makeProject() });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.project.extractPipelines[0]?.resources.map((r) => r.name)).toEqual([
      'faq',
      'handbook',
    ]);
    expect(Object.keys(result.project.extractPipelines[0]?.embed?.streams ?? {})).toEqual([
      'handbook',
      'faq',
    ]);
  });

  it('embeds only the streams of the resources a run names', async () => {
    const result = await validateProjectPipelines({
      projectRoot: makeProject(),
      resourceSelection: { pipeline: 'documents', resources: ['handbook'] },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.project.extractPipelines[0]?.resources).toEqual([{ name: 'handbook' }]);
    expect(Object.keys(result.project.extractPipelines[0]?.embed?.streams ?? {})).toEqual([
      'handbook',
    ]);
  });

  it('keeps the stream of a resource a run names by its path', async () => {
    const result = await validateProjectPipelines({
      projectRoot: makeProject(),
      resourceSelection: { pipeline: 'documents', resources: ['docs/handbook'] },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    // The extractor selects by declared name; the path stays as the name the run asked for.
    expect(result.project.extractPipelines[0]?.resources).toEqual([
      { name: 'handbook', requestedName: 'docs/handbook' },
    ]);
    expect(Object.keys(result.project.extractPipelines[0]?.embed?.streams ?? {})).toEqual([
      'handbook',
    ]);
  });

  it('keeps an exact chunk-stream key of a resource the run names', async () => {
    const root = makeProject();
    const config = path.join(root, 'dogsled.yml');
    fs.writeFileSync(
      config,
      fs
        .readFileSync(config, 'utf8')
        .replace('streams: { handbook:', 'streams: { handbook__chunks:')
    );

    const result = await validateProjectPipelines({
      projectRoot: root,
      resourceSelection: { pipeline: 'documents', resources: ['handbook'] },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(Object.keys(result.project.extractPipelines[0]?.embed?.streams ?? {})).toEqual([
      'handbook__chunks',
    ]);
  });

  it('validates the embed stream of a non-document resource a run names by its path', async () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, 'resources/files/docs/issues.yml'),
      `spec_version: '1'
type: resource
name: issues
integration: files
source:
  path: issues/*.jsonl
  format: jsonl
replication:
  method: full_refresh
output:
  body: { type: string, embedding_candidate: true }
`
    );
    const config = path.join(root, 'dogsled.yml');
    fs.writeFileSync(
      config,
      fs
        .readFileSync(config, 'utf8')
        .replace('streams: { handbook:', 'streams: { issues: [{ field: body }], handbook:')
    );

    // The catalog knows the source and its `issues` resource, as it does a bundled one.
    const validationCatalog = createValidationCatalog([
      {
        name: 'files',
        auth_setup: [],
        transports: ['rest'],
        default_transport: 'rest',
        resources: [
          {
            name: 'issues',
            entity: 'issues',
            input_names: [],
            output_fields: ['body'],
            embedding_candidates: ['body'],
            incremental: false,
          },
        ],
      },
    ]);

    const result = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog,
      resourceSelection: { pipeline: 'documents', resources: ['docs/issues'] },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(Object.keys(result.project.extractPipelines[0]?.embed?.streams ?? {})).toEqual([
      'issues',
    ]);
  });

  it('does not validate the embeds of another selector pipeline a run does not hold', async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, 'resources/files/guides'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'resources/files/guides/setup.yml'),
      documentResource('setup')
    );
    const config = path.join(root, 'dogsled.yml');
    fs.appendFileSync(
      config,
      `  guides:
    schedule: manual
    source: files
    destination: local
    resources: ['guides/*']
    embed:
      provider: openai
      model: text-embedding-3-small
      api_key: $OPENAI_API_KEY
      streams: { setup: [{ field: text }] }
`
    );
    const validationCatalog = createValidationCatalog([{ ...filesSource, resources: [] }]);

    const whole = await validateProjectPipelines({ projectRoot: root, validationCatalog });
    expect(whole.issues).toEqual([]);

    const run = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog,
      resourceSelection: { pipeline: 'documents', resources: ['handbook'] },
    });
    expect(run.issues).toEqual([]);
    expect(run.status).toBe('valid');
    if (run.status !== 'valid') return;
    const guides = run.project.extractPipelines.find((pipeline) => pipeline.name === 'guides');
    expect(guides?.embed).toBeUndefined();
  });

  it('keeps a chunk-stream key only for a document resource, not for an ordinary resource', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'resources/files/docs/issues.yml'), jsonlResource('issues'));
    fs.writeFileSync(
      path.join(root, 'resources/files/docs/issues__chunks.yml'),
      jsonlResource('issues__chunks')
    );
    const config = path.join(root, 'dogsled.yml');
    fs.writeFileSync(
      config,
      fs
        .readFileSync(config, 'utf8')
        .replace(
          'streams: { handbook:',
          'streams: { issues: [{ field: body }], issues__chunks: [{ field: body }], handbook:'
        )
    );
    const validationCatalog = createValidationCatalog([
      {
        ...filesSource,
        resources: ['issues', 'issues__chunks'].map((name) => ({
          name,
          entity: name,
          input_names: [],
          output_fields: ['body'],
          embedding_candidates: ['body'],
          incremental: false,
        })),
      },
    ]);

    const result = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog,
      resourceSelection: { pipeline: 'documents', resources: ['issues'] },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(Object.keys(result.project.extractPipelines[0]?.embed?.streams ?? {})).toEqual([
      'issues',
    ]);
  });

  it('embeds nothing for a run whose resources have no embedded stream', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'resources/files/docs/notes.yml'), documentResource('notes'));

    const result = await validateProjectPipelines({
      projectRoot: root,
      resourceSelection: { pipeline: 'documents', resources: ['notes'] },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.project.extractPipelines[0]?.embed).toBeUndefined();
  });
});
