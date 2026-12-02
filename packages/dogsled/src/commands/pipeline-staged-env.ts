import {
  applyHostEnvironmentDeclarations,
  getDestinations,
  getRuntimeEnv,
} from './pipeline-run-helpers.js';
import {
  buildDestinationLoadEnv,
  buildLoadEnv,
  preparePipelineWorkloadIdentity,
} from './pipeline-load-args.js';
import { SINGLE_DESTINATION_KEY } from './pipeline-staged.js';

import type { PipelineOptions } from './pipeline.js';

/**
 * Each destination's loader environment, planned from a host environment the way a run plans it.
 * A staged run plans them again from renewed credentials before publish; the keys stay the run's.
 */
export function stagedLoadEnvs(
  options: PipelineOptions,
  dependencies: { env?: NodeJS.ProcessEnv }
): Map<string, NodeJS.ProcessEnv> {
  const planned = applyHostEnvironmentDeclarations(options, dependencies.env);
  const destinations = getDestinations(planned);
  const runtimeEnv = getRuntimeEnv(dependencies);
  const { childEnv } = preparePipelineWorkloadIdentity(planned, destinations, runtimeEnv);
  if (destinations?.length) {
    return new Map(
      destinations.map((destination) => [
        destination.name,
        buildDestinationLoadEnv(childEnv, destination, runtimeEnv),
      ])
    );
  }
  return new Map([[SINGLE_DESTINATION_KEY, buildLoadEnv(childEnv, planned, runtimeEnv)]]);
}
