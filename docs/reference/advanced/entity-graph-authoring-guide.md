# Entity graph authoring guide

This guide maps each entity graph task to the command that does it, and walks through
the authoring loop from a new resolution spec to served entities. It's for operators
and coding agents that build and maintain entity graph specs. For an introduction with
a worked example, see [Entity graph](../../guides/entity-graph.md). For the stable ID
model that clustering, crosswalks, clean views, profiles, and survivorship share, see
[Entity graph stable entity IDs](entity-graph-stable-entity-ids.md).

In this guide, commands that don't start with `dogsled` are subcommands of
`dogsled entity-graph`. For every flag, see the
[CLI reference](../cli.md#dogsled-entity-graph).

## Command map

The following table lists common tasks and the commands for them:

| Task                                     | Command                                                                | Notes                                                                                                                                                                           |
| ---------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a project from a starter           | `quickstart [ENTITY]`, `scaffold ENTITY`, `fixtures copy NAME`         | `quickstart` inspects and bootstraps a local project. `scaffold` writes resolution, ontology, mention, and relationship specs. `fixtures list` shows the bundled fixtures.      |
| Start a new resolution spec              | `resolve init ENTITY`                                                  | Scaffolds a baseline YAML in the current spec directory (`entity-graph/` by default).                                                                                           |
| Validate spec structure                  | `resolve validate [entity...] --json`                                  | Use `--json` for agent consumption.                                                                                                                                             |
| Inspect compiled SQL before execution    | `resolve compile [entity...] -o ./sql`                                 | Use this before changing warehouse state.                                                                                                                                       |
| Run standardize, block, score, and route | `resolve run [entity...] --runner ./runner.js --json`                  | Populates `__standardized`, `__candidate_pairs`, `__pair_scores`, and `__review_queue`. With a colocated survivorship spec, also clusters and profiles; see the authoring loop. |
| Run a delta after a baseline             | `resolve run [entity...] --runner ./runner.js --incremental --json`    | Requires `query(sql)` to read `__resolve_state`; falls back to full on state/spec/watermark mismatch.                                                                           |
| Check runtime state                      | `resolve status`, `resolve estimate`                                   | `status` gives row counts; `estimate` shows threshold-band volumes.                                                                                                             |
| Estimate the next delta                  | `resolve estimate --incremental --runner ./runner.js --json`           | Uses resolve-state watermarks to show delta row/pair volume before a run.                                                                                                       |
| Debug a specific pair or entity cluster  | `resolve inspect pair`, `resolve inspect cluster`, `review show`       | Use these before changing thresholds, review decisions, or stable ID expectations.                                                                                              |
| Export review work                       | `review export ENTITY --template`                                      | Without `--runner`, the command writes the export SQL. Add a `--runner` with `query(sql)` to get CSV, JSON, or YAML rows.                                                       |
| Apply one decision programmatically      | `review decide --entity NAME --pair-id ID --decision VALUE`            | `VALUE` is one of `merge`, `not_match`, or `defer`. Prefer for one-off agent actions.                                                                                           |
| Apply a reviewed file or bundle          | `review apply --input PATH --entity NAME`                              | Accepts CSV, JSON, YAML, or `entity_graph_decision_bundle.v1`. Pass `-` as the path to read from standard input. `--batch-id` sets a stable batch ID for the decisions.         |
| Split records out of a cluster           | `review unmerge --entity NAME --cluster-id ID --keep RECORD_IDS`       | Keeps the listed records together and splits the rest out. `--dry-run` shows the SQL.                                                                                           |
| Agent-review the unreviewed gray zone    | `resolve review [entity...] --runner ./runner.js`                      | Model judge from `agent_policy.model` or external reviewer from `agent_policy.reviewer`; `--dry-run` returns the bundle without writing. See [Agent review](#agent-review).     |
| Rebuild identity outputs after review    | `resolve cluster`, then `resolve profile`                              | `cluster` rebuilds `__golden_record` and `__golden`. `profile` builds `__entity_profile`, `__entity_quality`, and activation projections.                                       |
| Export document mention review rows      | `mentions review export --runner ./runner.js --json`                   | Run `mentions extract` first. Each row starts with `review_id`, `decision`, and `confidence`, followed by the mention columns.                                                  |
| Generate a typed SDK                     | `dogsled sdk generate --lang ts --out ./generated/dogsled-sdk`         | Run after profiles are fresh; generated SDK keys match entity spec names.                                                                                                       |
| Read one golden entity                   | `get --entity NAME --id ENTITY_ID --runner ./runner.js --json`         | Returns the golden profile plus quality and crosswalk context.                                                                                                                  |
| Lookup/stage/assign one source record    | `match --entity NAME --input ./record.json --mode MODE`                | `lookup` is read-only; `stage`/`assign` mutate `__match_inbox`/identity tables and require valid IDs.                                                                           |
| Serve the access API locally             | `serve --port 8765 --runner ./runner.js --json`                        | Loopback/read-only by default. Add `--allow-writes` only for trusted local write flows.                                                                                         |
| Scan source fields for PII               | `pii scan --entity NAME --runner ./runner.js --json`                   | `--apply` writes reviewable Model Spec `pii: true` patches.                                                                                                                     |
| Erase a source record from graph outputs | `forget --entity NAME --source-ref REF --pk 'JSON' --json`             | Writes a tombstone, purges derived surfaces, and prevents resurrection on future runs.                                                                                          |
| Start survivorship and truthset specs    | `survivorship init ENTITY`, `truthset init ENTITY`                     | Check them with `survivorship validate` and `truthset validate`.                                                                                                                |
| Record survivorship decisions            | `survivorship run`, then `survivorship inspect`                        | Run after clustering. `survivorship run` writes the chosen value, source, and strategy for each attribute to `__survivorship_audit`.                                            |
| Measure or train threshold quality       | `truthset score`, `truthset tune`, then `truthset train`               | `train` emits Fellegi-Sunter `prior`/`m`/`u` estimates from labeled truthsets. `suggest thresholds` proposes thresholds from the same labels.                                   |
| Ask one agent task what to do next       | `agent triage --json`                                                  | Best entry point for unattended routines.                                                                                                                                       |
| Propose batch review decisions           | `agent review-batch --entity NAME --mode propose --runner ./runner.js` | Writes a proposal bundle for later `review apply`.                                                                                                                              |
| Apply batch review decisions             | `agent review-batch --entity NAME --mode apply --runner ./runner.js`   | Only when the task explicitly allows writes.                                                                                                                                    |
| Refresh downstream golden record outputs | `agent survivorship-refresh`                                           | Uses the current cluster state.                                                                                                                                                 |
| Regress thresholds against labels        | `agent truthset-regress`                                               | Wrapper around truthset scoring and recommendation flow.                                                                                                                        |
| Compile attribute lineage to warehouse   | `lineage compile --runner ./runner.js --json`                          | Writes schema-level provenance to `entity_graph.lineage`. Idempotent DELETE+INSERT per entity type.                                                                             |
| Query lineage for one attribute          | `lineage --entity NAME --attribute ATTR --runner ./runner.js --json`   | Returns the attribute's source tables. `is_complete=false` means a source alias doesn't resolve to a resolution input.                                                          |
| Explain entity with provenance           | `explain --subject entity --id ENTITY_ID --runner ./runner.js --json`  | Returns rows by section. The `lineage_provenance` section reads `entity_graph.lineage`; see [Entity graph column-level lineage](entity-graph-lineage-guide.md).                 |
| Compare specs with a Git ref             | `diff [ENTITY...] --base REF`                                          | Shows spec and compiled-output drift. The default base is `origin/main`.                                                                                                        |

## Authoring loop

The authoring loop has the following stages. The examples use the `company` entity from
the example project.

### Start from the example project

Use the
[B2B company master example](../../../packages/model-spec/examples/entity-graph-b2b-company-master/README.md)
as the concrete reference. It exercises resolution, review, survivorship, truthsets,
and agent tasks against one entity.

### Author and validate

To create, validate, and compile a resolution spec, run the following commands:

```bash
dogsled entity-graph resolve init company
dogsled entity-graph resolve validate company --json
dogsled entity-graph resolve compile company -o ./sql
```

If you're changing seeds too, validate them before the first warehouse run:

```bash
dogsled model seed validate --json
dogsled model seed load --runner ./runner.js --dialect DIALECT --json
```

Replace `DIALECT` with the SQL dialect of the warehouse that the runner connects to,
such as `duckdb` or `snowflake`.

### Run and inspect

To run resolution and inspect the results, run the following commands:

```bash
dogsled entity-graph resolve run company --runner ./runner.js --json
dogsled entity-graph resolve status company --runner ./runner.js --json
dogsled entity-graph resolve estimate company --runner ./runner.js --json
dogsled entity-graph resolve inspect pair --entity company --pair-id PAIR_ID --runner ./runner.js --json
dogsled entity-graph resolve inspect cluster --entity company --entity-id ENTITY_ID --runner ./runner.js --json
```

When a survivorship spec for the entity sits in the spec directory, as in the example
project, `resolve run` also runs clustering, profiling, and survivorship after
threshold routing. To stop after routing, pass `--without-survivorship`.

Use `resolve inspect pair` for pair-level context and `review show` for the
review-facing view of the same pair.

After the first full run writes `ENTITY__resolve_state`, use incremental mode for
ordinary refreshes:

```bash
dogsled entity-graph resolve estimate company --runner ./runner.js --incremental --json
dogsled entity-graph resolve run company --runner ./runner.js --incremental --json
```

Read the returned `mode` and `mode_reason` fields. A run that you request as
incremental runs in full when the baseline state is missing, the spec fingerprint
changed, or an input can't produce a safe delta watermark.

### Review and cluster

To review pairs, cluster, build profiles, extract mentions, and generate the SDK, run
the following commands:

```bash
dogsled entity-graph review export company --template --format csv --runner ./runner.js --output ./review/company_queue.csv
dogsled entity-graph review apply --input ./review/company_queue.csv --entity company --runner ./runner.js --json
dogsled entity-graph resolve cluster company --runner ./runner.js --json
dogsled entity-graph resolve profile company --runner ./runner.js --json
dogsled entity-graph mentions extract company --runner ./runner.js --fallback compromise --json
dogsled entity-graph mentions review export --runner ./runner.js --schema entity_graph --json
dogsled sdk generate --lang ts --out ./generated/dogsled-sdk --json
```

Use `review list` or `review decide` when an agent should make a few explicit
decisions instead of producing a whole file.

### Read and match live records

To read entities and match incoming records, run the following commands:

```bash
dogsled entity-graph get --entity company --id ENTITY_ID --runner ./runner.js --json
dogsled entity-graph match --entity company --input ./record.json --mode lookup --runner ./runner.js --json
dogsled entity-graph match --entity company --input ./record.json --mode stage --runner ./runner.js --json
dogsled entity-graph serve --port 8765 --runner ./runner.js --json
```

A `match` record must include the selected input's `id_fields` as non-null scalar
values. When several inputs could match the same field shape, add `source_ref` or
`_source_ref` to the record. `serve` binds to loopback and is read-only by default.
`assign` and `stage` over HTTP need `--allow-writes`, and a non-loopback bind needs both
`--allow-remote` and `DOGSLED_ENTITY_GRAPH_ALLOW_REMOTE=1`.

### Inspect stable IDs

After `resolve cluster`, the serving ID is `entity_id`. `cluster_id` is a compatibility
alias for `entity_id`, and `component_id` identifies the connected component, which
helps with debugging.

```bash
dogsled entity-graph resolve cluster company --runner ./runner.js --json
dogsled entity-graph resolve inspect cluster --entity company --entity-id ENTITY_ID --runner ./runner.js --json
```

The cluster JSON includes `entity_id_summary` counts for new, reused, merged, split,
and reactivated IDs. To explain merge aliases, reviewed splits, reactivation, or
clean-view metadata columns such as `ENTITY_GRAPH_ENTITY_ID`, see
[Entity graph stable entity IDs](entity-graph-stable-entity-ids.md).

### Build serving tables

To build the serving tables and check them, run the following commands:

```bash
dogsled entity-graph build company --runner ./runner.js --json
dogsled entity-graph status --runner ./runner.js --json
dogsled entity-graph audit verify --runner ./runner.js --json
dogsled entity-graph survivorship run company --runner ./runner.js --json
dogsled entity-graph survivorship inspect company --runner ./runner.js --json
```

`build` refreshes the identity tables for each entity, runs colocated survivorship
specs, and refreshes the shared `entity_graph.*` contract tables. To see the mutation
history of a cluster, run `audit list --cluster-id ID`.

The overview report is the only built-in report:

```bash
dogsled entity-graph resolve report overview --entity company --runner ./runner.js --format markdown
```

For other reports, query the contract tables directly:

```sql
-- Quality distribution
SELECT trust_tier, COUNT(*) AS clusters
FROM entity_graph.entity_quality_current
WHERE entity_type LIKE '%.company'
GROUP BY trust_tier;

-- Source coverage
SELECT source_system, COUNT(DISTINCT cluster_id) AS covered_clusters
FROM entity_graph.crosswalks
WHERE entity_type LIKE '%.company'
GROUP BY source_system;

-- Drift proxy: review backlog by band
SELECT threshold_band, COUNT(*) AS pending_pairs
FROM entity_graph.company__review_queue rq
LEFT JOIN entity_graph.company__review_decisions rd
  ON rq.pair_id = rd.pair_id
WHERE rd.pair_id IS NULL
GROUP BY threshold_band;
```

The contract tables prefix `entity_type` with the name of the spec directory, such as
`entity-graph.company`, so the queries match on the suffix.

### Regress thresholds with labels

To score, tune, and train thresholds against labeled pairs, run the following
commands:

```bash
dogsled entity-graph truthset score company --runner ./runner.js --json
dogsled entity-graph truthset tune company --runner ./runner.js --json
dogsled entity-graph truthset train company --runner ./runner.js --json
```

Truthset output is advisory. Treat tuned thresholds and trained Fellegi-Sunter weights
as inputs to a reviewed spec change.

## Agent workflow

Use the `agent` command group when a task is bounded and you want one command to return
a next action or a bundle of outputs:

```bash
dogsled entity-graph agent triage company --runner ./runner.js --json
dogsled entity-graph agent review-batch --entity company --mode propose --runner ./runner.js --json
dogsled entity-graph agent survivorship-refresh company --runner ./runner.js --json
dogsled entity-graph agent truthset-regress company --runner ./runner.js --json
```

Follow these rules when an agent runs these commands:

- Pass `--json` to every entity graph command whose output feeds another agent or
  script.
- Run `agent review-batch` with `--mode propose` unless the task allows writes.
- When a repository already defines policy, limits, or output paths, use its profiles
  under `entity-graph/agent/*.yml`.
- Treat the low-level commands as the source of truth. The `agent` commands wrap them;
  they don't replace them.

## Agent review

`resolve review` is a separate review step between `resolve run`, whose threshold
routing fills `__review_queue`, and `resolve cluster`, which folds applied merges into
golden records. It fetches the unreviewed pairs in the review band, asks a model judge
to decide each one (`merge`, `not_match`, or `defer`), and writes the decisions through
the same confidence gate as `review apply`:

- A decision whose confidence reaches `agent_policy.auto_apply_threshold` (default
  0.75) lands as `applied`.
- A decision with lower confidence lands as `proposed`, for a person to confirm.
- A `defer` decision lands as `deferred`.

`resolve run` doesn't review pairs; review happens only when you run `resolve review`.

You configure review in the resolution spec and a model role in `dogsled.yml`:

```yaml
# entity-graph/ENTITY_resolution.yml
agent_policy:
  enabled: true # required for resolve review to run
  model: reviewer # role name resolved against platform.models
  max_pairs_per_run: 25
  batch_size: 10
  max_cost_usd: 5
  auto_apply_threshold: 0.85
  context_fields: [name, website, phone, country]
  confirm_before_write: true # optional: CLI then requires --yes for real writes

entity_semantics: # folded into the judge's prompt
  definition: A company is a distinct legal business entity...
  positive_examples: ['Acme Corp ↔ Acme Corporation (same domain)']
  negative_examples: ['Acme US ↔ Acme Japan (regional subsidiaries)']

# dogsled.yml (same directory or any parent)
platform:
  models:
    reviewer:
      provider: anthropic
      model: claude-sonnet-4-5
      api_key: $ANTHROPIC_API_KEY # env indirection — never a literal
```

To run the judge without writing, then write the decisions, then fold applied merges
into the clusters, run the following commands:

```bash
dogsled entity-graph resolve review company --runner ./runner.js --dry-run --json  # judge runs, nothing written
dogsled entity-graph resolve review company --runner ./runner.js                   # gated decisions written
dogsled entity-graph resolve cluster company --runner ./runner.js                  # applied merges fold in
```

The review step behaves as follows:

- **Fail-soft.** Judge problems, such as provider errors, schema violations, and
  budget stops, never fail the run. The affected pairs come back as `defer` with a
  warning, and pairs that the run didn't reach stay in the queue for the next run.
- **Deterministic.** The judge uses temperature 0, a structured output schema, and a
  stable batch order. The step skips pairs that already have a decision.
- **Panel-aware.** When `agent_policy.panel` is enabled, a panel of model roles from
  `platform.models` reviews the pairs and decides by consensus.
- **Programmatic.** `reviewResolveProject(...)` in `@bobsled-inc/entity-graph/api`
  runs the same step for host applications. It accepts an `llmClient` override that
  bypasses `agent_policy` entirely. `@bobsled-inc/entity-graph` is a workspace package
  that's bundled inside `@bobsled-inc/dogsled` and isn't published on its own.

### External reviewer

Instead of the built-in model judge, `agent_policy.reviewer` sends each batch of pairs
to an agent that you host (`kind: http`) or run locally (`kind: command`):

```yaml
agent_policy:
  enabled: true
  reviewer:
    kind: http
    url: https://reviewer.example/review
    auth_token: ${{ env.DOGSLED_REVIEWER_TOKEN }} # env placeholder — never a literal
    timeout_s: 300
    poll_interval_s: 5
    # — or —
    # kind: command
    # command: 'node my-reviewer.mjs'
```

When you set `reviewer`, it takes precedence over `model` and `panel`. Its decisions
land with `decision_source: 'agent'`, and the model judge's decisions land with
`'agent_auto'`. Both go through the same confidence gate. A reviewer that times out,
crashes, or returns invalid output never fails the run: undecided pairs stay in the
queue, and the run finishes with warnings. For the request and response JSON, both
transports, and failure behavior, see the
[Entity graph external reviewer contract](entity-graph-reviewer-contract.md).

### Judge tier

`agent_policy.judge` chooses which kind of judge serves the review step for each
entity:

```yaml
agent_policy:
  enabled: true
  judge: agent # 'model' | 'agent'; omit for the default (model)
  reviewer: # required when judge: agent (unless a host injects one)
    kind: command
    command: 'node my-reviewer.mjs'
```

The `judge` field takes the following values:

- **Omitted (the default, `model`).** An external reviewer serves the step when one is
  configured. Otherwise, the model judge or panel serves it.
- **`model`.** Always use the built-in model judge. Dogsled ignores an external
  `reviewer` or `reviewerOverride` and warns about it, but a host-injected `llmClient`
  still applies. Use this value to keep an entity away from external agents.
- **`agent`.** Require an external reviewer. With no `reviewer` and no host override,
  the step skips with `skipped_reason: 'no_judge_configured'` and a warning that names
  the missing setting. It never falls back to the model judge.

A host-injected `llmClient` takes precedence over every tier. Skips are fail-soft: the
queue stays as it was and the run succeeds.

## Runner requirements

Commands that take `--runner` need a SQL runner module that exports `run(sql)`,
`query(sql)`, or both. The following table shows which commands need which function:

| Capability                  | Needed for                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run(sql)`                  | `resolve run`, `resolve cluster`, `resolve profile`, `review apply`, `review decide`, `dogsled model seed load`, `survivorship run`, `forget`, `lineage compile`                                                                                                                                                                                                                |
| `query(sql)`                | `review export` (for rows instead of SQL), `review list`, `review show`, `resolve status`, `resolve estimate`, `resolve inspect pair`, `resolve inspect cluster`, `get`, `match --mode lookup`, `serve` read endpoints, `survivorship inspect`, `truthset score`, `truthset tune`, `truthset train`, `agent triage`, `agent truthset-regress`, `pii scan`, `lineage`, `explain` |
| `run(sql)` and `query(sql)` | `resolve run --incremental`, `resolve review`, `match --mode stage`, `match --mode assign`, `serve --allow-writes`, `agent review-batch`, `agent survivorship-refresh`, `review feedback`                                                                                                                                                                                       |

A shared runner module that exports both functions works for every command in the loop.

## Related pages

- [Entity graph](../../guides/entity-graph.md): an introduction with a worked example.
- [Entity graph external reviewer contract](entity-graph-reviewer-contract.md): bring
  your own review agent.
- [Entity graph column-level lineage](entity-graph-lineage-guide.md): compile and query
  attribute lineage.
- [Entity graph stable entity IDs](entity-graph-stable-entity-ids.md): how IDs survive
  merges and splits.
- [Mention extraction](mention-extraction.md), [SDK generation](sdk-codegen.md), and
  [MCP read_source](mcp-read-source.md): link documents to entities and serve them.
- [Model Spec package](../../../packages/model-spec/README.md) and its
  [agent guide](../../../packages/model-spec/AGENTS.md).
- [Model profiler quick start](../../../packages/model-spec/docs/profiler-quickstart.md)
  and [Model profiler user guide](../../../packages/model-spec/docs/profiler-user-guide.md).
- [Skills package](../../../packages/skills/README.md) and the
  [model profiler](../../../.agents/skills/model-profiler/SKILL.md),
  [entity graph resolve](../../../.agents/skills/entity-graph-resolve/SKILL.md), and
  [entity graph authoring](../../../.agents/skills/entity-graph-authoring/SKILL.md)
  skills.
