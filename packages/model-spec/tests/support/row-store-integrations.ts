/** The integrations the row store's gated suites connect to. Secrets stay in the environment. */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import {
  EnvSecretResolver,
  IntegrationFileSchema,
  interpolateSecrets,
  type CustomRunnerRegistry,
  type IntegrationFile,
  type PostgresIntegration,
  type SnowflakeIntegration,
} from '@bobsled-inc/connections';

export function postgresIntegration(): PostgresIntegration {
  const env = process.env;
  return {
    spec_version: '1',
    type: 'integration',
    name: 'lake',
    source_type: 'postgres',
    connection: {
      host: env.DOGSLED_MODEL_SPEC_POSTGRES_HOST!,
      port: Number(env.DOGSLED_MODEL_SPEC_POSTGRES_PORT ?? 5432),
      database: env.DOGSLED_MODEL_SPEC_POSTGRES_DATABASE!,
    },
    auth: {
      type: 'password',
      user: env.DOGSLED_MODEL_SPEC_POSTGRES_USER!,
      password: env.DOGSLED_MODEL_SPEC_POSTGRES_PASSWORD!,
    },
  };
}

export async function readCheckpointIntegration(path: string): Promise<IntegrationFile> {
  return IntegrationFileSchema.parse(
    await interpolateSecrets(parse(await readFile(path, 'utf8')), new EnvSecretResolver())
  );
}

/** The opt-in cloud suites' integration when it is a Snowflake one. */
export async function snowflakeIntegration(): Promise<SnowflakeIntegration | undefined> {
  const path = process.env.DOGSLED_MODEL_SPEC_CHECKPOINT_INTEGRATION;
  if (!path || !process.env.DOGSLED_MODEL_SPEC_CHECKPOINT_SCHEMA) return undefined;
  const integration = await readCheckpointIntegration(path);
  return integration.source_type === 'snowflake' ? integration : undefined;
}

/** A host's own runner factories, so that it can prove the store through them before it switches.
 * Names an ES module that exports a `CustomRunnerRegistry` as `customRunners`. */
export async function hostRunners(): Promise<{ customRunners?: CustomRunnerRegistry }> {
  const path = process.env.DOGSLED_MODEL_SPEC_CHECKPOINT_RUNNERS;
  if (!path) return {};
  const { customRunners } = (await import(pathToFileURL(path).href)) as {
    customRunners: CustomRunnerRegistry;
  };
  return { customRunners };
}
