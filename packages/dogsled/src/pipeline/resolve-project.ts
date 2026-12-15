import { CommandError } from '@bobsled-inc/protocol';

import { resolveProjectPipelines } from '../runner/config/project-resolver.js';

import type { ProjectIndex } from '@bobsled-inc/project-index';
import type { ResolvePipelineRunOptions, ResolvedPipelineRunProject } from './contracts.js';

/** Resolve the project and the one extract pipeline a run asks for. */
export async function resolveDefaultPipelineRunProject(
  options: ResolvePipelineRunOptions,
  declaredEnvNames: readonly string[] = [],
  hostManagedModelAuth = false
): Promise<{ project: ResolvedPipelineRunProject; index: ProjectIndex }> {
  const project = await resolveProjectPipelines({
    projectRoot: options.projectRoot,
    configPath: options.configPath,
    ...(options.resources
      ? { resourceSelection: { pipeline: options.pipelineName, resources: options.resources } }
      : {}),
    declaredEnvNames,
    hostManagedModelAuth,
  });
  const pipeline = project.extractPipelines.find((entry) => entry.name === options.pipelineName);
  if (!pipeline) {
    const modelPipeline = project.modelPipelines.find(
      (entry) => entry.name === options.pipelineName
    );
    if (modelPipeline) {
      const models = Array.isArray(modelPipeline.models)
        ? ` ${modelPipeline.models.join(' ')}`
        : '';
      throw new CommandError(
        `Pipeline "${options.pipelineName}" is a models pipeline, which runs under an orchestrator. ` +
          `Run its models locally with: dogsled model run${models} --integration ${modelPipeline.connection}`,
        2
      );
    }
    const entityGraphPipeline = project.entityGraphPipelines.find(
      (entry) => entry.name === options.pipelineName
    );
    if (entityGraphPipeline) {
      const entities = Array.isArray(entityGraphPipeline.entities)
        ? ` ${entityGraphPipeline.entities.join(' ')}`
        : '';
      throw new CommandError(
        `Pipeline "${options.pipelineName}" is an entity-graph pipeline, which runs under an orchestrator. ` +
          `Run it locally with: dogsled entity-graph build${entities} (see --help for runner options)`,
        2
      );
    }
    const available = project.extractPipelines.map((entry) => entry.name).join(', ');
    throw new CommandError(
      `Pipeline "${options.pipelineName}" not found. Available: ${available}`,
      2
    );
  }
  const { config, projectRoot, warnings, index } = project;
  return { project: { config, pipeline, projectRoot, warnings }, index };
}
