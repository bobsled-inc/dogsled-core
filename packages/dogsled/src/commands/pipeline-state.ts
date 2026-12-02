import * as fs from 'node:fs';

import { spawnCommand, waitForProcess } from '../runtime/process.js';
import { resolveCliInvocation } from '../runtime/workspace.js';
import { setupPipelineSignalForwarding, throwIfPipelineAborted } from './pipeline-control.js';
import { stagedStatePath } from './pipeline-extract-args.js';
import { getRuntimeCwd } from './pipeline-run-helpers.js';
import {
  buildLogMessage,
  createChunkProcessor,
  createPipelineSummary,
  formatPipelineLogLine,
  writeLogLine,
} from './pipeline-summary.js';

import type { PipelineDependencies, PipelineOptions } from './pipeline.js';

export async function buildExtractEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): Promise<NodeJS.ProcessEnv> {
  try {
    const { getIntegrationsDir } = await import('@bobsled-inc/integrations');
    return {
      ...baseEnv,
      DOGSLED_BUNDLED_INTEGRATIONS_DIR: getIntegrationsDir(),
    };
  } catch {
    return baseEnv;
  }
}

/**
 * Where a run with several destinations finds the state to save. A file source keeps its state
 * in the capture folder, because its STATE messages leave out the files it read. Other sources
 * save the cursors of the STATE messages in the capture.
 */
export function capturedStateSource(
  captureDir: string,
  capturePath: string
): ['--staged-state' | '--capture-file', string] {
  const stagedPath = stagedStatePath(captureDir);
  return fs.existsSync(stagedPath)
    ? ['--staged-state', stagedPath]
    : ['--capture-file', capturePath];
}

/** Let the extractor save state it did not save while it ran. `source` says where that is. */
export async function commitState(
  source: string[],
  options: PipelineOptions,
  dependencies: PipelineDependencies,
  logStream: fs.WriteStream | undefined,
  redact: (value: string) => string,
  childEnv: NodeJS.ProcessEnv
): Promise<number> {
  const metaUrl = dependencies.metaUrl ?? import.meta.url;
  const invocation = resolveCliInvocation('extract', metaUrl, [
    'commit-state',
    '--integration',
    options.integration,
    ...source,
    '--log-format',
    'json',
    ...(options.verbose ? ['--verbose'] : []),
    ...(options.quiet ? ['--quiet'] : []),
    ...(options.stateBackend ? ['--state-backend', options.stateBackend] : []),
  ]);
  const child = spawnCommand(
    invocation,
    {
      cwd: getRuntimeCwd(dependencies),
      stdio: ['ignore', 'ignore', 'pipe'],
      env: await buildExtractEnv(childEnv),
    },
    dependencies
  );
  const removeSignalHandlers = setupPipelineSignalForwarding([child], dependencies.signal);

  try {
    if (child.stderr) {
      const processChunk = createChunkProcessor(
        createPipelineSummary(),
        '',
        (line) => {
          writeLogLine(formatPipelineLogLine(line, options.logFormat), logStream);
        },
        redact
      );
      const flushChunk = () => processChunk.flush();
      child.stderr.on('data', processChunk.handle);
      child.stderr.on('end', flushChunk);
      child.stderr.on('close', flushChunk);
    }

    const result = await waitForProcess(child, 'extract commit-state CLI');
    return result.exitCode;
  } finally {
    removeSignalHandlers();
  }
}

/**
 * Save the state that a file source kept back for a run with an embed stage and one destination.
 * Call it only when every stage has ended well: a bookmark saved earlier would pass files whose
 * rows or vectors never reached the destination.
 */
export async function commitStagedState(
  embedTmpDir: string | undefined,
  options: PipelineOptions,
  dependencies: PipelineDependencies,
  logStream: fs.WriteStream | undefined,
  redact: (value: string) => string,
  childEnv: NodeJS.ProcessEnv
): Promise<number> {
  const stagedPath = embedTmpDir && stagedStatePath(embedTmpDir);
  if (!stagedPath || !fs.existsSync(stagedPath)) return 0;

  throwIfPipelineAborted(dependencies.signal);
  dependencies.onStage?.('state', 'started');
  const exitCode = await commitState(
    ['--staged-state', stagedPath],
    options,
    dependencies,
    logStream,
    redact,
    childEnv
  );
  dependencies.onStage?.('state', 'completed');
  if (exitCode !== 0) {
    const message =
      'Failed to save extractor state after the load. The next run reads the files again.';
    writeLogLine(JSON.stringify(buildLogMessage('error', message)), logStream);
  }
  return exitCode;
}

/**
 * The state commit a staged run leaves for after publish: the state the extractor held back
 * (`--staged-state`) or the STATE lines a fan-out run kept (`--capture-file`). It writes to the
 * run's log file again, which the run itself closed.
 */
export function stagedStateCommit(
  flag: '--staged-state' | '--capture-file',
  file: string,
  options: PipelineOptions,
  dependencies: PipelineDependencies,
  redact: (value: string) => string,
  childEnv: NodeJS.ProcessEnv
): () => Promise<number> {
  return async () => {
    if (!fs.existsSync(file)) return 0;
    const logStream = options.logFile
      ? fs.createWriteStream(options.logFile, { flags: 'a' })
      : undefined;
    try {
      const exitCode = await commitState(
        [flag, file],
        options,
        dependencies,
        logStream,
        redact,
        childEnv
      );
      if (exitCode !== 0) {
        const message =
          'Failed to save extractor state after publish. The next run reads it again.';
        writeLogLine(JSON.stringify(buildLogMessage('error', message)), logStream);
      }
      return exitCode;
    } finally {
      logStream?.end();
    }
  };
}
