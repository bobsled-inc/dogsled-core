# Cutting a release

This page describes how maintainers version and publish `@bobsled-inc/dogsled`: what a
merge releases, how to run the Release workflow, and how to recover from a failed run.

## Package model

Dogsled publishes `@bobsled-inc/dogsled` with 15 workspace packages embedded in its
tarball. The supporting workspace packages are private, never publish on their own, and
stay at version 0.20.224. Only `packages/dogsled/package.json` carries the release
version. The workflow sets that version in the tagged commit, so the version on `main`
doesn't advance.

## Release on merge

The [Release on merge workflow](../.github/workflows/release-on-merge.yml) runs on every
push to `main`. It reads the merged pull request's Change Type through the GitHub API,
with trusted scripts from the merge commit on `main`. It never checks out the pull
request head, and it uses no secrets.

The Change Type decides whether a merge releases and sets the size of the version bump,
as shown in the following table:

| Change Type                                                  | Release                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `major`                                                      | Major. Under `0.x`, this advances the minor version, and the notes carry a Breaking banner. |
| `minor`                                                      | Minor.                                                                                      |
| `patch`, `performance`, `internal`, `documentation`, `tests` | Patch.                                                                                      |
| `dependencies`                                               | None on its own. The next release includes and lists it.                                    |
| `skip-release`                                               | None. Use it only in rare cases.                                                            |

A dependency update that also changes behavior or code uses `patch`, `minor`, or `major`,
not `dependencies`. Dependabot pull requests have no Change Type section and count as
`dependencies`. To release one, a maintainer adds exactly one of the following labels
before merging: `change-type: patch`, `change-type: minor`, or `change-type: major`. Two
of these labels fail the `pr-metadata` check and the release decision.

The `AUTO_RELEASE` repository variable controls the trigger:

- `off` or unset: nothing runs.
- `dry-run`: the decision goes to the job summary, and nothing else happens.
- `on`: a merge dispatches the Release workflow in `auto` mode.

In `auto` mode, preparation covers every pull request merged since the last stable
release tag and takes the highest increment. The prepare job summary lists each pull
request, its Change Type, and the result, so review it before you approve publication.
GitHub keeps at most one pending Release run and replaces an older pending run, but the
newer run still covers the same merges.

A commit without a merged pull request, or a pull request without exactly one valid
Change Type, fails the run. Fix the description, and then run the Release workflow from
`main` in `auto` mode. Merged pull requests from forks get the same treatment: the trigger
runs on the push to `main`, so their merge can dispatch a release. Publication still needs
the approval in `release-approval`. A revert of released code is `patch`. A revert of
unreleased code is `skip-release`.

## Run a release

To run a release, follow these steps:

1. Start the run. Merges dispatch `auto` releases. To release by hand, open the
   [Release workflow](../.github/workflows/release.yml), select `main`, and choose a mode
   and its inputs from the table after these steps.
1. Wait for the prepare job, which decides the version. Parallel jobs then check and pack
   the candidate. A run with nothing to release stops after the prepare job. A Slack
   notification goes out when a release awaits approval.
1. Review the candidate checks, the artifact report, and, for `auto`, the pull request
   table, and then approve the release in `release-approval`. This is the only approval;
   a rejection leaves no tag.
1. Wait for the tag job, which pushes the verified tag from the `release-tag` environment.
   That environment is limited to `main` and needs no approval.
1. After publication runs in `npm-release`, verify the registry integrity, the provenance,
   the GitHub release report and software bill of materials (SBOM), and a clean install
   without credentials.

The Release workflow takes the following modes and inputs:

| Mode        | Inputs                                                                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `new`       | Choose `bump: patch`, `minor`, or `major`. Under `0.x`, major advances the minor version. A `1.0.0` release requires a reviewed manifest transition.         |
| `auto`      | None. The increment comes from the pull requests merged since the last stable tag. With only `dependencies` and `skip-release` changes, nothing is released. |
| `preview`   | Supply a new `0.x.y-preview.N`. The workflow uses npm's `preview` dist-tag and creates a GitHub prerelease.                                                  |
| `retry`     | Supply an existing stable or preview version. The tag, the manifest, and the reviewed candidate must agree.                                                  |
| `bootstrap` | None. Only for the first publication of version `0.1.0` from a private repository; the publication policy refuses it otherwise.                              |

After the version decision, the following job groups run in parallel. They run the same
checks as CI, without a cache:

- `release-checks`: build, types, lint, and structural tests.
- `release-unit`: four test partitions.
- `release-packed-catalog`: a smoke test that imports the packed package.
- `release-audit`: the tarball, the SBOM, the consumer audit, and tag creation.

A `release-checks-ok` gate waits for all of them before the approval step. The report
records the tarball integrity and the CycloneDX SBOM. Public
releases use npm trusted publishing (OIDC) and require provenance.

A maintainer approves the release in the `release-approval` environment before any tag is
pushed. Tag creation runs in `release-tag`, which is limited to `main` and has no
reviewers. Publication runs in `npm-release`, which npm's trusted publisher is bound to.
The workflow pushes the verified tag with hooks turned off, and it doesn't push release
bookkeeping to `main`.

After you change bundled dependencies, build and run
`node scripts/release/third-party-notices.mjs`. Review
[THIRD_PARTY_NOTICES.md](../packages/dogsled/THIRD_PARTY_NOTICES.md) before you dispatch
the release.

## Recover from a failed run

The workflow sets npm fetch timeouts and retries, and time limits on the install,
packed-catalog, and release-verification steps. A stalled registry connection therefore
fails within minutes instead of using up the job.

To recover from a failure, use the following guidance:

- Investigate an interrupted run before you retry it.
- The packed-catalog check retries once on its own. If a check fails before a tag is
  pushed, re-run the failed jobs.
- npm reviews a new public version before it's readable, so the publish job polls the
  registry for up to 20 minutes and prints its progress every minute. If it times out,
  wait until the version is visible on npm, and then re-run the failed jobs.
- Rejecting the approval leaves no tag and no gap in the version numbers. The next merge
  that releases tries again.
- To ship an existing tag whose publication failed, use `retry` mode. An existing registry
  version must match the integrity of the reviewed tarball.
- Never replace a version tag or overwrite published bytes.
- If only the GitHub release finalization fails, re-run the failed jobs. The job creates a
  missing release and uploads only missing attachments. It fails if an existing
  attachment differs from the reviewed file, and it never overwrites or deletes anything.

## Release notifications

When a release awaits approval, two Slack messages appear:

1. The `notify` job sends the version, summary, pull request list, and breaking flag to
   Husky, the maintainers' notification service, with a GitHub OIDC token. Husky posts
   the Slack message and updates it later. A `release-status` job sends the outcome
   (`released` or `not_released`) so that Husky can update the message. Dogsled Core holds
   no Slack secrets. The only setting is `HUSKY_ORIGIN`, read from a secret or, without
   one, from the repository variable. When `HUSKY_ORIGIN` is unset, the workflow skips the
   notification, and the notification never fails the release.
1. The GitHub app for Slack posts the deployment approval with Approve and Reject buttons.
   To set it up, run `/github subscribe bobsled-inc/dogsled-core workflows` in Slack,
   filtered to the Release workflow. Each maintainer runs `/github signin` once.
