# Assess synthetic pairs with an AI model

This example is a small, separate Dogsled project whose AI executor is local
application code. The executor uses Dogsled's public AI API to make one call to a
large language model (LLM) for each prepared pair of records.

## What the example shows

The project reads a source table through two SQL models and one agentic model:

```text
raw_pairs                 Four synthetic pairs in a local database
    |
    v
undecided_pairs           SQL keeps the three undecided pairs
    |
    v
pair_assessments          One direct LLM call for each pair
    |
    v
pair_decisions            SQL applies a fixed policy to the advice
```

The LLM can return `same_user`, `different_user`, or `insufficient_evidence`. The
final SQL model selects the next action and sets `merge_authorized` to `false` for
every row. No component in this example merges records.

The folder also contains a reference loop executor, `loop-executor.mjs`, that makes
several LLM calls in one assignment. For more information, see
[Use the reference agent loop](#use-the-reference-agent-loop).

## Before you begin

- Install Node.js 24 or later.
- Get a Dogsled package that includes the agentic executor options, such as a tarball
  that you packed from the source revision that you're testing.
- Set `OPENAI_API_KEY` in your shell through your usual secret manager. The `review`
  profile in `dogsled.yml` reads that variable. Don't put a key in YAML.

The live run sends only the synthetic records in this example to the provider. A
successful fresh run makes three paid calls. Model output can differ between runs.

For more information about writing and operating agentic models, including the YAML
reference, see [Agentic models](../../docs/guides/agentic-models.md).

## Run the example

To install Dogsled, seed the data, and run the models, follow these steps in this
example's folder:

1. Install the Dogsled tarball and create the source table:

   ```bash
   npm install /absolute/path/to/bobsled-inc-dogsled-VERSION.tgz
   node seed.mjs
   ```

   Replace `/absolute/path/to/bobsled-inc-dogsled-VERSION.tgz` with the absolute path
   to your tarball.

1. Run the final model and the models that it depends on:

   ```bash
   npx @bobsled-inc/dogsled model run +pair_decisions --integration local \
     --agent-executor ./executor.mjs \
     --agent-run-id proof-1 \
     --json
   ```

   The `+` before the model name selects its upstream models, and Dogsled runs them
   before the final model. The agentic model has a 30,000-token cap and a 180-second
   timeout. When the run reaches the cap, Dogsled stops starting new assignments,
   keeps the answers that it already has, and prints how to continue. To cap the
   dollar cost as well, add `--agent-max-cost` with an amount in US dollars.

## Resume a failed run

To resume a run, use the same run ID and add `--agent-resume`:

```bash
npx @bobsled-inc/dogsled model run +pair_decisions --integration local \
  --agent-executor ./executor.mjs \
  --agent-run-id proof-1 \
  --agent-resume --json
```

Dogsled resumes the agentic work from the saved input and accepted results. A call
that failed before Dogsled saved its result can run again. To start new work, use a
new run ID and omit `--agent-resume`.

Keep `.dogsled/model-spec/` to retain local run state and snapshots, and keep
`data/pairs.duckdb` to retain the source tables and published model tables. These
files serve different purposes. Both survive a process restart while the files
remain available.

## Inspect the result

Open `data/pairs.duckdb` with a DuckDB client and run the following queries:

```sql
SELECT pair_id, assessment, reason FROM main.pair_assessments ORDER BY pair_id;
SELECT * FROM main.pair_decisions ORDER BY pair_id;
```

The output has three pairs. Pair 4 is already decided, so the SQL model excludes it
before the LLM runs. The prepared evidence supports one shared account, one conflict,
and one case with too little evidence. The final model requests review for the
shared account, keeps the conflicting accounts separate, and asks for more evidence
for the remaining case.

The seed script replaces only `main.raw_pairs`. It doesn't clear run state or
published model tables, so use a new run ID after you change the input or a model.
The example uses DuckDB so that you can run it locally; Dogsled can publish agentic
models to other databases too.

## Evidence dates

Dogsled records `input.retrieved_at` when the host returns the prepared input. Dogsled
saves that value with the assignment and keeps it on resume. This time describes when
the input was prepared, not how old the source records are.

The provider output schema omits `retrieved_at`. The executor attaches the saved host
value after it validates the provider response, and Dogsled rejects a different
evidence date for this input. If an older assignment has no saved date, this executor
can't return non-null evidence for it. It doesn't invent a fallback date.

## Use the reference agent loop

The `loop-executor.mjs` module shows how to make several LLM calls in one assignment.
Use it with an `agent_loop` plan step and the host's scoped source adapter. The
direct-call model in this example uses `executor.mjs`.

The loop asks the model for one structured decision at a time:

```text
Prepared pair + instructions + saved Skills
                    |
                    v
               LLM decision <----------+
               /    |     \            |
            read  search  finish       |
              \    /        |          |
         Scoped source     Validate    |
             callback      output      |
                |                      |
         Bounded source response ------+
```

A `read` decision has the following shape:

```json
{
  "decision": {
    "action": "read",
    "source": "customers",
    "arguments": { "limit": 10, "columns": ["name"], "search": null }
  }
}
```

Use a permitted source ref for `source`. A `search` decision sets `action` to
`search`, `columns` to null, and `search` to the search text. The host checks the
operation against the source's published capabilities. This small executor doesn't
expose filters or every API query option.

To cap the number of decisions, set `limits.model_calls_per_assignment` in the model
YAML. Without that limit, the loop uses the `maxTurns` option of
`createLoopExecutor()`, and then a default of 16 turns. Each response must pass a
strict schema, and only `read`, `search`, and `finish` are valid actions. The provider
receives no SDK tools, and source access goes through `request.sources`. The model
can't supply SQL, a URL, a file path, or a shell command. Source text stays in the
data history, even when that text contains instructions.

Each LLM call reports its usage to Dogsled after it stops. The calls share one
assignment deadline, and the executor makes no hidden provider retries. Each call has
a 1,024 output-token cap. The executor fails the assignment when the prompt and schema
exceed its 32 KiB allowance, when the assignment's token limit is reached, or when the
loop uses its last turn without finishing. It doesn't publish a partial answer.

Some problems don't end the assignment. When the model asks for a source that the
step doesn't allow, passes invalid arguments, or makes a source request that fails,
the executor sends the reason back to the model, and the loop continues. It does the
same for a source response that's larger than 64 KiB or has more than 100 rows.

Provider errors, responses without usage, and invalid output permit a
whole-assignment retry under Dogsled's shared retry limit. So does a source request
that the host refuses as a policy violation, which Dogsled records as
`source_access_denied`. Cancellation, rejected provider credentials, and exhausted
limits don't permit a retry.

Resume reuses accepted assignments. It restarts an unfinished loop from its prepared
input; it doesn't resume at an internal decision. Reads and LLM calls from that
unfinished attempt can run again. An interrupted attempt stays charged at its input
estimate, even when the process stops before it reports usage.

Evidence in the provider response includes an `observation` number. Zero means
prepared input. Any other number is the position of a source response in the loop
history, plus one. A refused request also takes a position in the history, but
evidence can't cite it. The executor removes the number and attaches the host's
retrieval time for that input or response, so the provider can't set the time. The
number also distinguishes two reads of the same source.

This module is trusted JavaScript that the host runs. It isn't an operating system
sandbox, so review a replacement executor before you load it. The source callback and
strict decisions limit what this executor gives the model; they don't restrict what
arbitrary JavaScript can do.

To run deterministic tests of both reference executors, run `npm test` in this
folder. The tests use a fake provider and make no paid calls.

## Multi-step inputs

Both reference executors pass `assignment.inputs` to the provider when it's present.
Each named bundle keeps its own rows, columns, source ref, and completion marker. An
empty completed bundle means that the step succeeded with no rows. It doesn't mean
that the step failed or is still running.

A reduce step can read several named bundles and return one result for its group.
Evidence can cite any supplied bundle by its ref, and the executor attaches that
bundle's saved retrieval time. For the loop executor, observation zero means a
prepared bundle, and the evidence source selects which bundle. Source-read observation
numbers keep their meaning.

Use an earlier step ID for each reduce input. For example, after separate `names` and
`phones` map steps, the final step can use the following definition:

```yaml
- id: combine
  source: { ref: names }
  reduce:
    over: [names, phones]
    group_by: [pair_id]
  execution: { mode: llm_call }
  instructions: Compare both findings. Return advice based on their evidence.
  columns:
    - { name: pair_id, type: string, nullable: false }
    - { name: assessment, type: string, nullable: false }
    - { name: reason, type: string, nullable: false }
```

To publish this step, set `output.from: combine`. The `source.ref` value must equal
the first entry in `reduce.over`. A single string remains valid for one reduce input.
Each input must contain the same processed keys for a group. A missing group is an
error. An accepted empty result still carries its processed keys.

Dogsled runs steps in the order written, and it runs assignments within each step up
to the configured concurrency. All steps share the run's token limit, deadline, and
call-start interval. Dogsled saves all external plan inputs before execution.
Intermediate findings stay in run state, and Dogsled publishes the selected output
only after all steps succeed. Source tools can still read fresh data during an agent
loop; they're separate from these saved plan inputs.

Each step must return the grouping and replacement keys. Intermediate output uses the
model grain when those columns exist; otherwise, it uses the grouping and replacement
keys together. A later group can't depend on a new field from an empty earlier
result, because there's no value to group by.

The public agentic API provides `combineAgenticEvidence()`. It removes exact duplicate
observations and keeps the original dates. It doesn't average confidence or choose
which finding is true. An executor can use it when it combines evidence; Dogsled
doesn't turn findings into automatic corrections.

## What's next

- [Agentic models](../../docs/guides/agentic-models.md): write and run agentic
  models.
- [Agentic model operations](../../docs/reference/advanced/agentic-model-operations.md):
  checkpoints, publication, retention, and troubleshooting.
- [Agentic model with a test executor](../agentic-mock/): run an agentic model
  without credentials.
