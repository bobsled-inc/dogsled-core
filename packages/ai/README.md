# @bobsled-inc/ai

The `@bobsled-inc/ai` package gives Dogsled provider-neutral AI functions. It resolves
configured model roles, enforces per-call and daily budgets, and provides structured
generation, streaming, and embedding helpers. This page describes the package for
contributors and for host applications that call it.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own, so applications import it from `@bobsled-inc/dogsled/ai`.

## Where it fits

Agentic models, `dogsled embed`, the entity graph, the extractor, and `dogsled ai test`
use this package to call model providers. Model roles and credentials come from the project's `platform.models`
configuration. For how to set them up, see
[Embeddings and AI providers](../../docs/guides/embeddings-and-ai.md).

## Usage

The following example resolves the `default` model role and asks for a structured
result:

```typescript
import { generateStructured, resolveModelConnection } from '@bobsled-inc/dogsled/ai';

const connection = resolveModelConnection('default', config);

const result = await generateStructured(connection, {
  schema,
  prompt: 'Return the requested structured result.',
});
```

`config` is the project configuration. Dogsled resolves provider credentials through
the connection configuration, so don't put raw credentials in project files.

## Bounded structured calls

`generateStructured` accepts `abortSignal`, `maxOutputTokens`, and `maxRetries`. Set
`maxRetries: 0` when a host records each attempt itself. The optional `usage` field
holds the measured input, output, and total tokens, and a failed result can carry it
too. When `usage` is absent, the usage is unknown. Don't treat the legacy `tokenUsage`
fallback as a measured count.

Dogsled enforces cost budgets by default. A host that owns a token budget can pass
`{ costBudgetMode: 'observe' }` as the third argument, which skips cost limits and
only reports the estimated cost. Provider model objects resolve on first use, so a
text call doesn't require an embedding model.

## Embedding dimension

`embedMany` asks for `connection.dimension` only when the model accepts one: OpenAI
`text-embedding-3-*`, Google `gemini-embedding-*`, Amazon Bedrock's Titan Text
Embeddings v2 and Cohere Embed v4, and Ollama models. For other models, it sends no
dimension.

## Host-supplied embeddings

`connectHostEmbedding({ url, token })` connects to an embedding model that a host
application serves. The URL must use HTTPS. Before it sends any text, the function
asks the host for the model and its limits. The `embed(texts)` method of the result
sends the texts in batches; its `vectors` field holds a vector, or `null`, for each
text. For the contract, see
[Host-supplied embeddings](../../docs/reference/host-embeddings.md).

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/ai build
pnpm --filter @bobsled-inc/ai typecheck
pnpm --filter @bobsled-inc/ai test:unit
```

## Related documentation

- [Embeddings and AI providers](../../docs/guides/embeddings-and-ai.md): model roles,
  provider checks, and embeddings.
- [Agentic models](../../docs/guides/agentic-models.md): typed results from an AI
  executor.
- [Host-supplied embeddings](../../docs/reference/host-embeddings.md): the endpoint a
  host application provides.
