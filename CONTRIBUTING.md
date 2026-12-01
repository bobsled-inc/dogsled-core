# Contributing to Dogsled

Thank you for helping improve Dogsled. This page explains what contributions the
project accepts, how to sign off your commits, how to set up a development environment,
and what the maintainers expect in commits and pull requests.

## Contribution policy

Outside code contributions are limited to small fixes: roughly twelve changed lines
whose complete effect a maintainer can check by reading the patch. The project isn't
looking for broader outside implementation work.

AI makes producing code faster, but reviewing a change and keeping the whole product
consistent still takes careful attention. For that reason, the maintainers and their
agents implement accepted ideas. Share useful problems and proposals even when they
need a larger change. The maintainers might revise this policy as the project matures.

## What we welcome

- **Bug reports.** Report a reproducible bug in a
  [GitHub issue](https://github.com/bobsled-inc/dogsled-core/issues/new/choose).
- **Ideas, features, and connector requests.** Discuss them in
  [GitHub Discussions](https://github.com/bobsled-inc/dogsled-core/discussions). For a
  connector, use the
  [connector request form](https://github.com/bobsled-inc/dogsled-core/discussions/new?category=connector-requests)
  to describe the API or system, its authentication type, the objects that you need,
  and a synthetic response.
- **Small fixes.** Submit a fix when reading the patch is enough to establish that it's
  correct. Explain the concrete bug and how a reviewer can verify every effect of the fix by
  reading the patch.

Maintainers close larger patches and low-value changes, including pull requests that
only fix typos, with a link to this policy. Meeting the line count doesn't guarantee
acceptance; the maintainers decide whether a fix fits. When an outside pull request
exceeds the guideline, the contribution-policy workflow adds a label and posts one
notice. The workflow never closes a pull request.

Follow the [Code of Conduct](CODE_OF_CONDUCT.md). Keep security reports private: use
the contact and private reporting instructions in the [security policy](SECURITY.md),
never a public issue or discussion. Don't include credentials, customer details, or
private data in any submission.

## Sign off accepted fixes

Dogsled is licensed under Apache-2.0. Contributions that you submit for inclusion use
that license and require the
[Developer Certificate of Origin, version 1.1](https://developercertificate.org/)
(DCO). A sign-off certifies that you have the right to submit the contribution under
that certificate. Read the certificate before you sign off; a sign-off isn't a
cryptographic signature.

To add your sign-off to a commit, run the following command:

```bash
git commit -s
```

To add a missing sign-off to your latest unpublished commit, run the following command:

```bash
git commit --amend --no-edit -s
```

To sign off several of your own commits on a pull request branch, use an interactive
rebase against the current upstream base and amend each unsigned commit. If you
already pushed the branch, coordinate with your collaborators before you push the
rewritten branch with `--force-with-lease`. Don't sign off on someone else's behalf,
and don't rewrite the shared default branch.

## Develop and verify a small fix

Before you begin, install Node.js 24 or later and pnpm 10.30.2.

To set up the repository and run the full gate, follow these steps:

1. Start from the current `main` branch.
1. Install the dependencies from the lockfile, prepare the SQLite native module, and
   run the gate:

   ```bash
   pnpm install --frozen-lockfile
   pnpm setup:sqlite
   pnpm precommit
   ```

   The `pnpm setup:sqlite` step installs the native SQLite module that some data
   commands use.

Dependency lifecycle scripts stay turned off. While you iterate, use the focused build,
typecheck, lint, and unit-test commands of the package that you change. For package
boundaries and the rest of the engineering guidance, see [AGENTS.md](AGENTS.md). Never
commit credentials.

### Continuous integration for pull requests

CI for pull requests from forks uses a read-only GitHub token and no repository
secrets. It runs the following checks:

- The build and the security guards.
- Type, lint, documentation, and format checks.
- Unit and structural tests.
- Packed-catalog checks.
- Showcases that need no credentials.
- An outsider suite that tests the installed package.

GitHub might require a maintainer to approve the first run for a new contributor. The
public, metadata-only policy job runs in the context of the base branch, with
permission to label and comment on pull requests; it never checks out or runs the
submitted code. The required `pr-metadata` check verifies the Change Type of every pull
request and the DCO sign-off on every commit.

### Change Types and releases

Select exactly one Change Type in the pull request template. When a pull request merges
into `main`, a new version is released after a maintainer approves it. The Change Type
sets the version increment:

- `major` and `minor` release that increment.
- `dependencies` doesn't release on its own; the change ships with the next release.
- `skip-release` releases nothing, and every other Change Type releases a patch.

A dependency update that also changes behavior or code uses `patch`, `minor`, or
`major`. On a Dependabot pull request, a maintainer sets the type with one
`change-type: patch`, `change-type: minor`, or `change-type: major` label.
`skip-release` is a rarely used option for changes that must not publish. A revert of
released code is `patch`, and a revert of unreleased code is `skip-release`.
Maintainers can help you classify a small fix. For more information, see
[Cutting a release](docs/releases.md).

### Dependency checks

The network dependency audit runs on pull requests that change `package.json`,
`pnpm-lock.yaml`, or `pnpm-workspace.yaml`, on `main`, on a weekly schedule, on manual
dispatch, and in release artifact checks. When you have network access, run
`pnpm security:audit`.

Dependency updates wait for a 7-day minimum release age, except for owner-approved,
exact-version security-fix exemptions that are listed in
[Installed dependency security](docs/dependency-security.md). A daily health check
monitors expired exemptions, approaching deadlines, and consumer audit findings. For
more information, see
[Daily release health check](docs/dependency-security.md#daily-release-health-check).

## Commits and pull requests

The following rules apply to everyone, maintainers included:

- **Pull request title:** an imperative sentence of about 72 characters or fewer that
  describes the effect for users, such as "Add an RFC 8707 resource to OAuth2 client
  credentials." Release notes are generated from these titles. Don't use `feat:` or
  `fix:` prefixes; the Change Type records the kind of change.
- **Pull request description:** what changes and why, written so that anyone can read
  it. Fill in the template and select exactly one Change Type.
- **Commits:** one logical change per commit, an imperative subject line, a body that
  explains why, and a DCO sign-off (`git commit -s`).

## Documentation changes

Documentation follows the [documentation style guide](docs/documentation-style.md),
which builds on the Google developer documentation style guide. Before you submit a
documentation change, run the checks in
[Before you submit](docs/documentation-style.md#before-you-submit).

## AI-assisted contributions

You can use AI tools to prepare a contribution. Your DCO sign-off certifies that you
have the right to submit all contributed material, including output that an AI tool
helped produce. Don't submit third-party code or text without the required rights and
attribution, and disclose any upstream material that a tool reproduced.
