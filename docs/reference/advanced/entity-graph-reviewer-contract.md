# Entity graph external reviewer contract

The agent review step, `dogsled entity-graph resolve review`, can send the unreviewed
pairs in the review band to an external reviewer: an agent that you host or run
locally, used instead of the built-in model judge. This page is the contract for such
a reviewer: the request that Dogsled sends, the response that it expects, and what
happens when something fails.

You configure the reviewer in the resolution spec:

```yaml
# entity-graph/<entity>_resolution.yml
agent_policy:
  enabled: true
  judge: agent # optional tier selector; absent → model (see below)
  reviewer: # optional; absent → in-dogsled model judge (agent_policy.model)
    kind: http # http | command
    url: https://reviewer.example/review # kind: http
    auth_token: ${{ env.DOGSLED_REVIEWER_TOKEN }} # env placeholder — never a literal
    timeout_s: 300 # default 300; per batch of pairs
    poll_interval_s: 5 # http only; default 5
    # command: 'my-reviewer --json'           # kind: command (mutually exclusive with url)
```

## Judge tier

`agent_policy.judge` chooses which kind of judge serves the review step. You set it for
each entity, so pinning one entity's tier doesn't affect another entity in the same run.

| `judge`                        | Who serves the step                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Omitted (the default, `model`) | An external transport (`reviewerOverride`, then `agent_policy.reviewer`) serves the step when one is configured. Otherwise, the built-in model judge or panel serves it.                                                                                                  |
| `model`                        | Always the built-in model judge. Dogsled ignores `reviewerOverride` and `agent_policy.reviewer`, so a host can't upgrade an entity that's pinned to the model. It reports an ignored override as a warning.                                                               |
| `agent`                        | An external reviewer transport (`reviewerOverride`, then `agent_policy.reviewer`) is required. If neither is available, the step skips with `skipped_reason: 'no_judge_configured'` and a warning that names the missing setting. It never falls back to the model judge. |

A host-injected `llmClient`, which is meant for programmatic use and tests, takes
precedence over every tier, including a pinned `judge`. Skips are fail-soft: when an
agent-tier entity has no reviewer, the queue stays as it was and the run doesn't fail.

After the tier picks a lane, `resolve review` uses the first judge in the following
order:

1. A host-injected `llmClient`.
1. `reviewerOverride`, which a host passes programmatically.
1. `agent_policy.reviewer`.
1. `agent_policy.model`, as a single judge, a panel, or both.

Dogsled writes external reviewer decisions with `decision_source: 'agent'` and model
judge decisions with `'agent_auto'`.

## Request

Both transports receive the same JSON document, with `version` set to
`entity_graph_review_request.v1`. Over `http`, it's the POST body. Over `command`, it
arrives on standard input. Dogsled sends one request per batch of pairs; the batch size
is `agent_policy.batch_size`, which defaults to 100. The following example shows a
request:

```jsonc
{
  "version": "entity_graph_review_request.v1",
  "job": {
    "entity": "company", // entity being resolved
    "max_pairs": 200, // number of pairs in THIS request
    "timeout_s": 300, // your deadline: Dogsled stops waiting after this
    "max_cost_usd": 50.0, // optional (additive); present only when agent_policy.max_cost_usd is set
  },
  "context": {
    // Optional; present when the resolution spec declares entity_semantics.
    "entity_semantics": {
      "definition": "A company is a distinct legal business entity...",
      "categories": [{ "name": "brand", "description": "Consumer brand." }],
      "positive_examples": ["Acme Corp ↔ Acme Corporation (same domain)"],
      "negative_examples": ["Acme US ↔ Acme Japan (regional subsidiaries)"],
    },
    // Optional; precedent text summarizing prior confirmed/rejected decisions.
    "learning_context": "...",
    "target_schema": "entity_graph",
    "dialect": "duckdb",
  },
  // PairContext[], camelCase — exactly Dogsled's type.
  "pairs": [
    {
      "pairId": "a1|b1",
      "recordAId": "a1",
      "recordBId": "b1",
      "sourceA": "crm",
      "sourceB": "billing",
      "compositeScore": 0.73,
      "fields": {
        "name": { "a": "Acme Corp", "b": "acme corp", "score": 0.93 },
        "domain": { "a": "acme.com", "b": "acme.com", "score": 1 },
      },
    },
  ],
}
```

## Response

Each decision has the following shape, which matches Dogsled's camelCase
`PairDecision` type:

```jsonc
{
  "pairId": "a1|b1", // must match a pairId from the request
  "decision": "merge", // "merge" | "not_match" | "defer"
  "confidence": 0.92, // [0, 1]; out-of-range values are clamped
  "reasoning": "Same domain and near-identical name.",
}
```

All four fields are required. Dogsled drops a decision that's missing one or that has
the wrong type.

A `defer` decision means that a person should look at the pair: the pair lands in the
human review queue as `deferred`. Leaving a pair out of the response means that the
reviewer didn't get to it: the pair stays in the agent queue for the next run. Leave a
pair out rather than guess with low confidence.

### Usage reporting

Any decisions response can carry an optional `usage` block: the synchronous
`200 { decisions }` body, the asynchronous poll `{ status: "done", decisions }` body,
and the command transport's standard output. Both fields in the block are optional, and
a missing block has no effect:

```jsonc
{
  "decisions": [ ... ],
  "usage": {
    "tokens_used": 12000, // optional; accumulated across batches
    "cost_usd": 0.42, // optional; accumulated across batches
  }
}
```

Dogsled adds up `usage` across every batch of a run. When `job.max_cost_usd` is set and
the total `cost_usd` reaches it, Dogsled stops sending batches, and the remaining pairs
stay in the queue for the next run. The model judge applies the same cost limit.
Dogsled ignores unknown keys and treats a malformed `usage` block as missing.

### HTTP transport

Dogsled sends each request as follows:

```text
POST {url}
Authorization: Bearer {auth_token}     (when auth_token is configured)
Content-Type: application/json
```

For small batches, respond synchronously:

```text
200 OK
{ "decisions": [ PairDecision, ... ] }
```

Otherwise, acknowledge the request and let Dogsled poll:

```text
202 Accepted
{ "job_id": "abc123" }
```

Dogsled then polls `GET {url}/{job_id}`, with the same bearer token, every
`poll_interval_s` seconds until `timeout_s` runs out. Each poll response is one of the
following:

```jsonc
{ "status": "running" }
{ "status": "done", "decisions": [ ... ] }
{ "status": "failed", "error": "why" }
```

The reviewer URL must use `https`, because a bearer token travels with every request.
Plain `http` is allowed only for loopback hosts. Dogsled refuses HTTP redirects:
respond directly from the configured URL, or the request counts as a transport failure.

### Command transport

Dogsled runs the command without a shell. Give `command` as an argument array, such as
`[node, reviewer.mjs]`, or as a string, which Dogsled splits into arguments without
expanding variables. Outside quotes, a string command can't contain shell operators
such as `|`, `;`, `&`, `<`, `>`, `$`, or backticks. The process gets only the `PATH`,
`SystemRoot`, `TMPDIR`, `TMP`, `TEMP`, and `LANG` environment variables.

The process receives the request JSON on standard input. It must print one JSON
document to standard output, such as the following, and exit with status 0:

```json
{ "decisions": [] }
```

Dogsled treats a non-zero exit status, output that isn't valid JSON, and a process
still running at `timeout_s` as transport failures. It stops a process that runs past
`timeout_s`.

The following minimal reviewer merges the pairs that it's sure about and defers the
rest:

```js
// my-reviewer.mjs — reads the request on stdin, merges everything it is sure about
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const request = JSON.parse(raw);
process.stdout.write(
  JSON.stringify({
    decisions: request.pairs.map((pair) => ({
      pairId: pair.pairId,
      decision: pair.compositeScore > 0.9 ? 'merge' : 'defer',
      confidence: pair.compositeScore,
      reasoning: `composite score ${pair.compositeScore}`,
    })),
  })
);
```

To use it, configure the reviewer as follows:

```yaml
agent_policy:
  enabled: true
  reviewer:
    kind: command
    command: 'node my-reviewer.mjs'
    timeout_s: 120
```

## Failure behavior

A reviewer problem never fails the run. After a timeout, a transport error, output that
isn't JSON, or a `failed` job status, the affected pairs get no decision and stay in the
review queue for the next attempt. The run finishes successfully (exit status 0) with
warnings that describe what happened.

Within an otherwise valid response, Dogsled handles decisions as follows:

- It drops decisions for unknown `pairId` values, with a warning.
- It keeps the first of several decisions for the same pair, with a warning.
- It drops malformed decisions, with a warning.
- It clamps `confidence` values outside `[0, 1]`.

Valid decisions then go through the same confidence gate as every other review path:

- A decision whose confidence reaches `agent_policy.auto_apply_threshold` (default
  0.75) is `applied`.
- A decision with lower confidence is `proposed`, for a person to confirm.
- A `defer` decision is `deferred`.

The next `resolve cluster` folds applied merges into golden records.

## Secrets

`auth_token` must be an environment variable placeholder, such as `$MY_TOKEN` or
`${{ env.MY_TOKEN }}`. Dogsled resolves it at run time through the project's secret
resolver, from the `--secrets FILE` option or the process environment. Spec validation
rejects a literal token.

## Programmatic use

Code inside this repository can skip the YAML and pass a reviewer directly.
`reviewResolveProject` comes from the `@bobsled-inc/entity-graph` workspace package,
which `@bobsled-inc/dogsled` bundles but doesn't export, so an application outside this
repository can't import it:

```ts
import { reviewResolveProject } from '@bobsled-inc/entity-graph/api';

await reviewResolveProject({
  cwd,
  integration: 'warehouse',
  reviewerOverride: { kind: 'http', url: '...', authToken: '${{ env.TOKEN }}' },
  // or llmClient: { reviewPairs: async (pairs, options) => [...] } to bypass transports
});
```

`reviewerOverride` takes precedence over the spec's `agent_policy.reviewer`, and an
injected `llmClient` takes precedence over both.

## Related pages

- [Entity graph authoring guide](entity-graph-authoring-guide.md#agent-review): agent
  review configuration, the model judge, and panels.
- [Entity graph demo project](../../../workspace/entity-graph-demo/README.md): a DuckDB
  project with a sample command reviewer, `sample-reviewer.mjs`.
