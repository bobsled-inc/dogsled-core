import * as path from 'node:path';

import { CommandError } from '@bobsled-inc/protocol';
import { getDestinations } from './pipeline-run-helpers.js';
import { stagedExtractArgs, stagedExtractorStatePath } from './pipeline-staged.js';
import type { PipelineOptions } from './pipeline.js';

/**
 * Host declarations already validated against the explicit host map, narrowed
 * to the names the extractor child actually receives. Destination-only
 * credentials (for example Snowflake workload identity sources and any alias
 * holding the same token) are removed from the extractor environment, so they
 * must not be declared to it either.
 */
export function extractorDeclaredEnvNames(
  declaredEnvNames: readonly string[] | undefined,
  extractorEnv: NodeJS.ProcessEnv
): string[] {
  return (declaredEnvNames ?? []).filter(
    (name) => Object.hasOwn(extractorEnv, name) && extractorEnv[name] !== undefined
  );
}

/** Where the extractor keeps the state of a file source until the later stages have ended well. */
export function stagedStatePath(folder: string): string {
  return path.join(folder, 'extractor-state.json');
}

/**
 * Whether a load of the run replaces a table, for every Resource, at one destination, or for one
 * Resource. Its extractor must then load every file it selects, so it gets no disk to stop for.
 */
function loadReplacesTables(options: PipelineOptions): boolean {
  const destinations = getDestinations(options);
  const strategies = [
    ...(destinations?.length
      ? destinations.map((destination) => options.loadStrategy ?? destination.load_strategy)
      : [options.loadStrategy]),
    ...Object.values(options.resourceLoadStrategy ?? {}),
  ];
  return options.fullRefresh === true || strategies.includes('full_refresh');
}

export function buildPipelineExtractArgs(
  resourceNames: string[],
  options: PipelineOptions,
  embed: { configPath: string; tmpDir: string } | undefined,
  deferStateWrite: boolean,
  extractorEnv: NodeJS.ProcessEnv,
  /** Set when the run captures the extract for several destinations: how many there are. */
  captureDestinations?: number
): string[] {
  // Resource names come from Project configuration and land in argv as
  // positionals, so one must never parse as a flag: `--host-env-names-json`
  // decides which reserved credentials the extractor may read.
  const flagLikeName = resourceNames.find((name) => name.startsWith('-'));
  if (flagLikeName !== undefined) {
    throw new CommandError(`Invalid resource name "${flagLikeName}".`, 2);
  }
  const args = ['run', ...resourceNames, '--integration', options.integration];
  // Sent even when empty: the flag also tells the extractor a host owns this
  // run, so its ambient environment grants no reserved credentials.
  if (options.declaredEnvNames !== undefined) {
    args.push(
      '--host-env-names-json',
      JSON.stringify(extractorDeclaredEnvNames(options.declaredEnvNames, extractorEnv))
    );
  }

  if (options.fullRefresh || options.startDate || options.endDate) {
    args.push('--full-refresh');
  }
  if (options.batch) args.push('--batch');
  if (options.batchFormat) args.push('--batch-format', options.batchFormat);
  if (options.emitModelSpecSource) {
    args.push('--emit-model-spec-source');
    if (embed) args.push('--embed-config-file', embed.configPath);
  }
  args.push(deferStateWrite ? '--no-state-write' : '--advance-state');
  // A staged run holds the state of every source until publish, because it discards its staging
  // when it fails. An embed stage holds a file source's state until the load has ended well; other
  // sources save as they always did, so a failed run does not read their records a second time.
  const heldState = deferStateWrite
    ? undefined
    : options.staged
      ? stagedExtractorStatePath(options.staged)
      : embed && stagedStatePath(embed.tmpDir);
  if (heldState) args.push('--staged-state', heldState);
  if (heldState && options.staged) args.push('--hold-all-state');
  if (options.staged && !loadReplacesTables(options)) {
    args.push(...stagedExtractArgs(options.staged, captureDestinations));
  }
  if (options.batchSize) args.push('--batch-size', String(options.batchSize));
  if (options.limit) args.push('--limit', String(options.limit));
  if (options.stateBackend) args.push('--state-backend', options.stateBackend);
  if (options.warehouse !== undefined) args.push('--warehouse', options.warehouse);
  if (options.queryTag !== undefined) args.push('--query-tag', options.queryTag);
  if (options.verbose) args.push('--verbose');
  // Child telemetry stays structured and complete even when the parent presents
  // pretty or quiet logs. The parent parses metrics first, then decides which
  // lines to display.
  args.push('--log-format', 'json');
  if (options.via) args.push('--default-via', options.via);
  if (options.resourceVia) {
    for (const name of Object.keys(options.resourceVia).sort()) {
      args.push('--resource-via', `${name}:${options.resourceVia[name]}`);
    }
  }
  // Per-resource inputs travel as ONE JSON payload rather than delimited pairs:
  // input values are arbitrary user data (they may contain `:`, `=`, commas, or
  // newlines), so a `<resource>:<key>=<value>` flag could not round-trip them
  // safely. Keys are sorted so the emitted argv stays deterministic.
  if (options.resourceInputs && Object.keys(options.resourceInputs).length > 0) {
    const sorted = Object.fromEntries(
      Object.keys(options.resourceInputs)
        .sort()
        .map((name) => [name, options.resourceInputs![name]])
    );
    args.push('--resource-inputs-json', JSON.stringify(sorted));
  }
  if (options.resourceInputMatrices && Object.keys(options.resourceInputMatrices).length > 0) {
    const sorted = Object.fromEntries(
      Object.keys(options.resourceInputMatrices)
        .sort()
        .map((name) => [name, options.resourceInputMatrices![name]])
    );
    args.push('--resource-input-matrices-json', JSON.stringify(sorted));
  }
  if (
    options.resourceInputMatrixConcurrency &&
    Object.keys(options.resourceInputMatrixConcurrency).length > 0
  ) {
    const sorted = Object.fromEntries(
      Object.keys(options.resourceInputMatrixConcurrency)
        .sort()
        .map((name) => [name, options.resourceInputMatrixConcurrency![name]])
    );
    args.push('--resource-input-matrix-concurrency-json', JSON.stringify(sorted));
  }
  for (const input of options.input ?? []) {
    args.push('--input', input);
  }
  if (options.startDate) args.push('--input', `start_date=${options.startDate}`);
  if (options.endDate) args.push('--input', `end_date=${options.endDate}`);

  return args;
}
