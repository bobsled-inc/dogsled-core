import { documentStreamNames } from '@bobsled-inc/extractor';
import type { ProjectIndex } from '@bobsled-inc/project-index';
import { CommandError, EXIT_VALIDATION, withDeclaredAuthEnvVars } from '@bobsled-inc/protocol';

import type { PipelineOptions } from '../commands/pipeline.js';
import { requireHostEmbeddingFor } from '../commands/pipeline-run-helpers.js';
import {
  assertVectorColumnsPipeline,
  type VectorColumnsOptions,
} from '../commands/pipeline-vector-columns.js';
import { documentResourceNames, resolveEmbedStreams } from '../runner/config/embed-streams.js';
import type { ResolvedPipeline } from '../runner/config/loader.js';
import { openProjectForLookup } from '../runner/config/project-files.js';
import type { EmbedConfig } from '../runner/config/schema.js';

interface PipelineEmbed {
  pipeline: ResolvedPipeline;
  embed: EmbedConfig;
  projectRoot: string;
  /** The index of the project, unless a host resolved the pipeline. */
  index: ProjectIndex | undefined;
  declaredEnvNames: readonly string[];
  env: NodeJS.ProcessEnv;
}

/**
 * The embed block a run hands to the embedder: keyed by stream, with the host's declared
 * names. A host that resolves the pipeline may have changed the project files after it read
 * them, so they are read again, as the extractor will read and, where one is broken, report
 * them. Like a destination's missing variable, a missing endpoint or token of a host-supplied
 * model is refused before the run starts.
 */
export function resolvePipelineEmbed({
  pipeline,
  embed,
  projectRoot,
  index,
  declaredEnvNames,
  env,
}: PipelineEmbed): EmbedConfig {
  requireHostEmbeddingFor(embed, env);
  const project = openProjectForLookup(projectRoot, index);
  const { streams, errors } = resolveEmbedStreams(pipeline, embed, project);
  if (errors.length > 0) {
    throw new CommandError(
      errors.map(({ path, message }) => `${path}: ${message}`).join('\n'),
      EXIT_VALIDATION
    );
  }
  return withDeclaredAuthEnvVars({ ...embed, streams }, declaredEnvNames) as EmbedConfig;
}

/**
 * Refuse a run shape that vector column instructions don't support, and plan only the vector
 * columns of the streams that the selected Resources send.
 */
export function prepareVectorColumns(
  options: { vectorColumns?: VectorColumnsOptions; staged?: unknown },
  pipelineOptions: PipelineOptions,
  run: {
    pipeline: ResolvedPipeline;
    project: { projectRoot: string };
    index: ProjectIndex | undefined;
    resourceNames: readonly string[];
  }
): void {
  assertVectorColumnsPipeline(options, pipelineOptions);
  if (!options.vectorColumns) return;
  const project = openProjectForLookup(run.project.projectRoot, run.index);
  const documents = documentResourceNames(run.pipeline, project);
  // As the extractor names them: a document Resource sends its document streams, every other
  // Resource one stream of its name.
  pipelineOptions.vectorStreams = run.resourceNames.flatMap((name) =>
    documents.has(name) ? Object.values(documentStreamNames(name)) : [name]
  );
}
