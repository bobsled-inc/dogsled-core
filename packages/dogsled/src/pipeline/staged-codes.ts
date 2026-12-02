import {
  STAGING_DEADLINE as LOADER_STAGING_DEADLINE,
  STAGING_DISK_FULL as LOADER_STAGING_DISK_FULL,
} from '@bobsled-inc/loader';

/**
 * The `PipelineRunError.code` of a staged run that stopped for disk or time before it published
 * anything. They follow the style of the other codes, `PIPELINE_FAILED` and the like. The loader
 * logs the same stops in snake_case, as `error_code`; `publicStopCode()` maps it at the boundary.
 */
export const STAGING_DISK_FULL = 'STAGING_DISK_FULL';
export const STAGING_DEADLINE = 'STAGING_DEADLINE';
export type StagingStopCode = typeof STAGING_DISK_FULL | typeof STAGING_DEADLINE;

/** The public code for a stop that the loader logged with its own `error_code`. */
export function publicStopCode(
  loaderCode: typeof LOADER_STAGING_DISK_FULL | typeof LOADER_STAGING_DEADLINE
): StagingStopCode {
  return loaderCode === LOADER_STAGING_DISK_FULL ? STAGING_DISK_FULL : STAGING_DEADLINE;
}
