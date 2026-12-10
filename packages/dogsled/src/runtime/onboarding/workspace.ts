import YAML from 'yaml';
import { parseResourceSelector } from '../../runner/config/resource-selector.js';
import { inputFiles, readBounded } from './files.js';

export interface ProjectFile {
  path: string;
  content: string;
  language: string;
}
export interface LineageNode {
  id: string;
  label: string;
  kind: string;
  description: string;
  available: boolean;
}
export interface ProjectLineage {
  nodes: LineageNode[];
  edges: { from: string; to: string }[];
}
const sensitive =
  /secret|password|credential|authorization|api.?key|access.?token|refresh.?token|private.?key|^token$|^key$/i;
function clean(value: unknown, key = ''): unknown {
  if (sensitive.test(key)) {
    return typeof value === 'string' && /^\$[A-Z_][A-Z0-9_]*$/.test(value) ? value : '[REDACTED]';
  }
  if (Array.isArray(value)) return value.map((v) => clean(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
  }
  if (typeof value !== 'string') return value;
  let text = value;
  for (const [name, secret] of Object.entries(process.env)) {
    if (sensitive.test(name) && secret) text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/\b(?:sk-[\w-]+|Bearer\s+[\w.-]+)/gi, '[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@')
    .replace(/([?&](?:key|token|secret|password)=)[^\s&#]+/gi, '$1[REDACTED]');
}
type WorkspaceRecord = { path: string; value: Record<string, unknown> };

/** The integration a resource belongs to: as `resourceIntegration` in project-index resolves it. */
function resourceOwner(record: WorkspaceRecord): string | undefined {
  const { integration, extract } = record.value;
  if (typeof integration === 'string') return integration;
  const nested = (extract as { integration?: unknown } | null | undefined)?.integration;
  if (typeof nested === 'string') return nested;
  const [root, owner, ...rest] = record.path.split('/');
  return root === 'resources' && rest.length > 0 ? owner : undefined;
}

/**
 * The resource files a pipeline's `resources:` list selects: each name or path, and each
 * folder selector (`*`, `<folder>/*`, `<folder>/**`) by the folder it covers below
 * `resources/<source>/`. Each is listed once, by the name its file declares, with the
 * `table` override an entry for that file sets, whatever its order beside a selector.
 */
function selectedResources(
  pipeline: { source?: unknown; resources?: unknown },
  records: readonly WorkspaceRecord[]
): { name: string; resource: WorkspaceRecord; table?: string }[] {
  const entries = pipeline.resources === '*' ? ['*'] : pipeline.resources;
  if (!Array.isArray(entries)) return [];
  const prefix = `resources/${pipeline.source}/`;
  const found = new Map<string, { name: string; resource: WorkspaceRecord; table?: string }>();
  const tables = new Map<string, string>();
  const add = (resource: WorkspaceRecord | undefined) => {
    const name = resource?.value['name'];
    if (resource && typeof name === 'string') found.set(resource.path, { name, resource });
    return resource;
  };
  for (const selected of entries) {
    const text =
      typeof selected === 'string' ? selected : (selected as { resource?: unknown })?.resource;
    if (typeof text !== 'string') continue;
    const parsed = parseResourceSelector(text);
    if (parsed.status === 'invalid') continue;
    if (parsed.status === 'not_selector') {
      // As the runner resolves a name: a path-like entry is a file below the source folder,
      // and a bare name is the declared name.
      const isPath = /[\\/]/.test(text);
      const resource = add(
        records.find(
          (r) =>
            r.path.startsWith('resources/') &&
            resourceOwner(r) === pipeline.source &&
            (isPath
              ? r.path === `${prefix}${text}.yml` || r.path === `${prefix}${text}.yaml`
              : r.value['name'] === text)
        )
      );
      const table = (selected as { table?: unknown }).table;
      if (resource && typeof table === 'string') tables.set(resource.path, table);
      continue;
    }
    const { selector } = parsed;
    for (const r of records) {
      if (!r.path.startsWith(prefix) || resourceOwner(r) !== pipeline.source) continue;
      const folder = r.path.slice(prefix.length).split('/').slice(0, -1).join('/');
      if (
        selector.kind === 'all' ||
        folder === selector.folder ||
        (selector.recursive && folder.startsWith(`${selector.folder}/`))
      ) {
        add(r);
      }
    }
  }
  return [...found.values()].map((entry) => {
    const table = tables.get(entry.resource.path);
    return table === undefined ? entry : { ...entry, table };
  });
}

export async function projectWorkspace(
  root: string,
  dataDirectory?: string
): Promise<{ files: ProjectFile[]; lineage: ProjectLineage }> {
  const files: ProjectFile[] = [];
  const records: { path: string; value: Record<string, unknown> }[] = [];
  let bytes = 0;
  for (const path of await inputFiles(root, dataDirectory)) {
    // Only authored definitions and SQL. Data, runtime config, executors and environment files stay private.
    if (
      !/^(models|sources|metrics|relationships|integrations|resources|queries|entity-graph)\/[^\n]+\.(ya?ml|sql)$/.test(
        path
      ) &&
      !/^dogsled\.ya?ml$/.test(path)
    ) {
      continue;
    }
    const raw = await readBounded(root, path);
    if (
      Buffer.byteLength(raw) > 64 * 1024 ||
      bytes + Buffer.byteLength(raw) > 512 * 1024 ||
      files.length >= 100
    ) {
      continue;
    }
    let content: string;
    if (/\.ya?ml$/.test(path)) {
      const value: unknown = YAML.parse(raw, { maxAliasCount: 0 });
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const safe = clean(value) as Record<string, unknown>;
      content = YAML.stringify(safe);
      records.push({ path, value: safe });
    } else content = String(clean(raw));
    bytes += Buffer.byteLength(content);
    files.push({ path, content, language: path.endsWith('.sql') ? 'sql' : 'yaml' });
  }
  const nodes: LineageNode[] = records.map(({ path, value }) => ({
    id: path,
    label: String(value['name'] ?? path),
    kind: String(value['type'] ?? path.split('/')[0]),
    description: String(value['description'] ?? ''),
    available: true,
  }));
  const edges: ProjectLineage['edges'] = [];
  function link(ref: string, to: string) {
    const record = records.find(({ path, value }) =>
      ref.includes('.')
        ? path.startsWith('sources/') &&
          `${value['connection'] ?? value['integration']}.${value['name']}` === ref
        : path.startsWith('models/') && value['name'] === ref
    );
    const from = record?.path ?? `unresolved:${ref}`;
    if (!nodes.some((n) => n.id === from)) {
      nodes.push({
        id: from,
        label: ref,
        kind: 'source or model',
        description: 'Referenced definition not found in this preview.',
        available: false,
      });
    }
    if (from !== to && !edges.some((e) => e.from === from && e.to === to)) edges.push({ from, to });
  }
  for (const { path, value } of records) {
    if (path.startsWith('relationships/')) continue; // Relationships are not data dependencies.
    const source = value['source'] as { ref?: unknown } | undefined;
    if (typeof source?.ref === 'string') link(source.ref, path);
    const sources = value['sources'];
    if (sources && typeof sources === 'object') {
      for (const v of Object.values(sources)) {
        if (v && typeof v === 'object' && typeof v.ref === 'string') link(v.ref, path);
      }
    }
    if (Array.isArray(value['joins'])) {
      for (const v of value['joins']) if (v && typeof v.ref === 'string') link(v.ref, path);
    }
    if (path.startsWith('metrics/') && typeof value['model'] === 'string') {
      link(value['model'], path);
    }
    if (typeof value['integration'] === 'string') {
      const parent = records.find(
        (r) =>
          r.path.startsWith(value['resource'] ? 'resources/' : 'integrations/') &&
          r.value['name'] === (value['resource'] ?? value['integration']) &&
          (!value['resource'] || r.value['integration'] === value['integration'])
      );
      if (parent) edges.push({ from: parent.path, to: path });
    }
  }
  // Connect API resources to raw sources only when an explicit ETL destination and table agree.
  for (const config of records.filter((r) => /^dogsled\.ya?ml$/.test(r.path))) {
    const destinations = config.value['destinations'] as
      Record<string, { schema?: string; table_prefix?: string }> | undefined;
    const pipelines = config.value['pipelines'];
    if (!pipelines || typeof pipelines !== 'object') continue;
    for (const [pipelineName, pipeline] of Object.entries(pipelines)) {
      if (!pipeline || typeof pipeline.destination !== 'string') continue;
      const schema = destinations?.[pipeline.destination]?.schema;
      if (!schema) continue;
      // As the runner names tables: the destination's prefix, else the pipeline's, else
      // `<pipeline>__`. An empty prefix is a prefix.
      const tablePrefix =
        destinations?.[pipeline.destination]?.table_prefix ??
        pipeline.table_prefix ??
        `${pipelineName}__`;
      for (const { name, resource, table: override } of selectedResources(pipeline, records)) {
        const table = `${schema}.${override ?? `${tablePrefix}${name}`}`;
        for (const source of records.filter(
          (r) =>
            r.path.startsWith('sources/') &&
            r.value['connection'] === pipeline.destination &&
            r.value['table'] === table
        )) {
          edges.push({ from: resource.path, to: source.path });
        }
      }
    }
  }
  return { files, lineage: { nodes, edges } };
}
