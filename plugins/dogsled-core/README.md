# Dogsled Core plugin for Claude Code and Codex

The Dogsled Core plugin installs Dogsled's Built-in Skills together in Claude Code or
Codex. With it, you can ask your coding agent to set up a project, build a pipeline,
define data models, or diagnose a failed run.

The plugin contains instructions and reference documents. It uses the agent's
terminal tool to run Dogsled. It doesn't install the CLI, add a hosted service,
connect accounts, or run commands when you install it.

## Install in Claude Code

To add the Dogsled marketplace and install the plugin, run these commands inside
Claude Code:

```text
/plugin marketplace add bobsled-inc/dogsled-core
/plugin install dogsled-core@dogsled
```

Open your project folder in Claude Code and ask:

> Use dogsled-get-started to install Dogsled and set up my project.

The skill checks for Node.js 24 or later and installs Dogsled in your project if
needed. For the guided tutorial, run `/dogsled-core:dogsled-tutorials`.

## Install in Codex

To add the Dogsled marketplace and install the plugin, run these commands in your
terminal with the Codex CLI:

```bash
codex plugin marketplace add bobsled-inc/dogsled-core
codex plugin add dogsled-core@dogsled
```

Start a new Codex chat in your project folder and ask:

> Use dogsled-get-started to install Dogsled and set up my project.

The skill checks for Node.js 24 or later and installs Dogsled in your project if
needed. In the Codex desktop app, you can also select the Dogsled marketplace in
Plugins and install Dogsled Core there after you add the marketplace.

## Install the Dogsled CLI

The setup skill can install the CLI for you. To install it yourself, use Node.js 24
or later and run these commands in your data project:

```bash
npm install @bobsled-inc/dogsled
npx dogsled --help
```

Ask the agent to use `npx dogsled` for a project-local installation. The CLI and the
plugin are released separately. The database drivers and credentials you need depend
on the source and destination you choose. Keep credentials in environment variables,
never in skill files or committed configuration.

## Update

In Claude Code, run `/plugin marketplace update dogsled` and then
`/plugin update dogsled-core@dogsled`. In Codex, run
`codex plugin marketplace upgrade dogsled` to refresh the marketplace, or use the
plugin manager in the desktop app. Start a new chat after you update.

## Maintain this bundle

Edit the skills in `.agents/skills/` in the repository. Don't edit the generated skill
copies in this folder. Only skills marked `exposed: true` ship in the plugin. Both
apps use the same skill files: their catalog files, `.claude-plugin/marketplace.json`
and `.agents/plugins/marketplace.json`, point to this folder. To test a checkout that
isn't on the default branch, add the marketplace by its absolute folder path instead
of `bobsled-inc/dogsled-core`.

To regenerate and check the bundle, run the following commands from the repository
root:

```bash
pnpm --filter @bobsled-inc/skills generate:manifest
pnpm skills:check
pnpm --filter @bobsled-inc/skills test:unit
claude plugin validate plugins/dogsled-core
claude plugin validate .claude-plugin/marketplace.json
```

Generation expands document includes and copies skill-local Markdown references.
Links to other repository documents point to their public GitHub pages. Commit the
generated files with the source changes. Bump `PLUGIN_VERSION` in
`packages/skills/scripts/build-plugins.ts` when you publish changes to the bundle. The
unit tests check for stale or missing files and load skills from an isolated copy of
the plugin.

CI and `pnpm precommit` run `pnpm skills:check` before any build. This read-only check
doesn't use the build cache: it compares freshly generated output with the files in
the checkout. It fails on changed, missing, or extra skill files, so a build can't hide
stale committed copies by rewriting them first. Publishing and plugin version bumps are
separate maintainer steps.

This GitHub marketplace doesn't list Dogsled in either provider's official plugin
directory. An official listing needs a separate submission.
