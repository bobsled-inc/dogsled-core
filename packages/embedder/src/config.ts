import {
  BedrockRegionSchema,
  ModelAuthEnvVarsSchema,
  OllamaBaseUrlSchema,
  validateModelProviderConfig,
  ModelProviderConfigError,
  VECTOR_MODEL_ID_PATTERN,
} from '@bobsled-inc/protocol';
import { z } from 'zod';

export const EmbedFieldConfigSchema = z
  .object({
    field: z.string().min(1),
    as: z.string().min(1).optional(),
  })
  .strict();

export const EmbedStreamsSchema = z
  .record(z.string(), z.array(EmbedFieldConfigSchema).min(1))
  .refine((streams) => Object.keys(streams).length > 0, {
    message: 'Embed config must configure at least one stream',
  });

/** Declared so the property stays readable on the whole union; a value is refused. */
const SuppliedByHostSchema = z
  .undefined({
    error: 'provider "host" takes no cost_budget_usd: the host application supplies the model',
  })
  .optional();

/**
 * The exact id of the host's embedding model, such as `acme/embed-2`: 1 to 200 printable ASCII
 * characters without quotes, backslashes or backticks, as a host names its model.
 */
const HostModelIdSchema = z
  .string()
  .regex(
    VECTOR_MODEL_ID_PATTERN,
    'model must be 1 to 200 printable ASCII characters without quotes, backslashes or backticks'
  )
  .optional();

/**
 * An embedding model that the host application supplies through
 * `DOGSLED_HOST_EMBEDDING_URL` and `DOGSLED_HOST_EMBEDDING_TOKEN`.
 */
const HostEmbedConfigSchema = z
  .object({
    provider: z.literal('host'),
    /** Unused. Accepted because a host's declared names are added to every embed block. */
    auth_env_vars: ModelAuthEnvVarsSchema,
    /** Checked against the host's model. Never sent. */
    dimension: z.number().int().positive().optional(),
    streams: EmbedStreamsSchema,
    /**
     * Checked against the host's model unless the host gives vector column instructions, which
     * name each column's model. Never chooses a provider.
     */
    model: HostModelIdSchema,
    cost_budget_usd: SuppliedByHostSchema,
  })
  .strict();

export function createEmbedConfigSchema<TApiKeySchema extends z.ZodType<string>>(
  apiKeySchema: TApiKeySchema
) {
  const baseFields = {
    model: z.string().min(1),
    auth_env_vars: ModelAuthEnvVarsSchema,
    dimension: z.number().int().positive().optional(),
    cost_budget_usd: z.number().positive().optional(),
    streams: EmbedStreamsSchema,
  } as const;

  return z
    .discriminatedUnion('provider', [
      z
        .object({
          ...baseFields,
          provider: z.literal('amazon-bedrock'),
          region: BedrockRegionSchema.default('us-east-1'),
          api_key: apiKeySchema.optional(),
        })
        .strict(),
      z
        .object({
          ...baseFields,
          provider: z.enum(['openai', 'anthropic', 'google', 'openrouter']),
          api_key: apiKeySchema,
        })
        .strict(),
      z
        .object({
          ...baseFields,
          provider: z.literal('ollama'),
          base_url: OllamaBaseUrlSchema.default('http://127.0.0.1:11434/api'),
        })
        .strict(),
      HostEmbedConfigSchema,
    ])
    .superRefine((config, ctx) => {
      try {
        validateModelProviderConfig(config);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: [error instanceof ModelProviderConfigError ? error.field : 'api_key'],
          message: error instanceof Error ? error.message : 'Invalid provider configuration',
        });
      }
    });
}

export const EmbedderConfigSchema = createEmbedConfigSchema(z.string().min(1));

export type EmbedFieldConfig = z.infer<typeof EmbedFieldConfigSchema>;
export type EmbedderConfig = z.infer<typeof EmbedderConfigSchema>;
export type HostEmbedConfig = Extract<EmbedderConfig, { provider: 'host' }>;
export type ProviderEmbedConfig = Exclude<EmbedderConfig, { provider: 'host' }>;
export { outputColumnName } from './output-column.js';
