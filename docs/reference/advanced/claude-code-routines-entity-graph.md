# Claude Code routines for the entity graph

This page explains how to run entity graph maintenance from a Claude Code routine, or
from any coding agent session that runs without a person watching. The
`dogsled entity-graph agent` commands suit these runs: each one does a single bounded
task and returns JSON, and the write policy lives in versioned files in the repository.

## Routine pattern

To run one entity graph task in a routine, follow these steps:

1. Read the [entity graph resolve skill](../../../.agents/skills/entity-graph-resolve/SKILL.md).
   If the task authors or debugs specs, also read the
   [entity graph authoring skill](../../../.agents/skills/entity-graph-authoring/SKILL.md).
1. Run exactly one `dogsled entity-graph agent ... --json` command.
1. Use `--mode propose` unless the routine prompt explicitly allows writes.
1. If writes are allowed, use a profile under `entity-graph/agent/*.yml`, so that
   limits, post-apply actions, and bundle output paths are versioned in Git. To create a
   profile, run `dogsled entity-graph agent init-profile NAME`.

## Commands

The following commands cover the common tasks:

```bash
dogsled entity-graph agent triage company --runner ./runner.js --json
dogsled entity-graph agent review-batch --entity company --mode propose --runner ./runner.js --json
dogsled entity-graph agent review-batch --profile ./entity-graph/agent/company_review_batch.yml --runner ./runner.js --json
dogsled entity-graph agent survivorship-refresh company --runner ./runner.js --json
dogsled entity-graph agent truthset-regress company --runner ./runner.js --json
```

## Prompt guidance

When you write the routine's prompt, follow these practices:

- Ask for one task per run.
- Ask the routine to pass `--json` and to use the repository's profiles.
- Make proposal mode the default, and allow apply mode only when the prompt says so.
- Set post-apply actions explicitly with `--post-apply`: `none`, `cluster`, or
  `cluster,survivorship`.

For more information about the agent commands, see the
[Entity graph authoring guide](entity-graph-authoring-guide.md#agent-workflow).
