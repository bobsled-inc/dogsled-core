# Security policy

This policy explains which versions of Dogsled Core receive security fixes, how to
report a vulnerability, and how the maintainers protect releases and dependencies. For
how Dogsled handles data, credentials, and network access when it runs, see
[Security and data handling](docs/security-and-data-handling.md).

## Supported versions

Security fixes target the latest released `0.x` minor version of Dogsled. Older minor
versions don't receive fixes. The maintainers might ask you to reproduce a finding on
the latest patch release of that minor version.

## Report a vulnerability

Report a vulnerability privately through one of the following channels:

- Email `security@dogsledai.com`.
- Use [GitHub private vulnerability reporting](https://github.com/bobsled-inc/dogsled-core/security/advisories/new).

Don't report a suspected vulnerability in a public issue, discussion, or pull request.

Include the following information in your report:

- The affected version.
- The command or configuration that triggers the issue.
- Steps to reproduce the issue.
- The impact, and the preconditions that an attacker needs.
- Any disclosure deadline that you're working to.

Use synthetic data, and leave out credentials and other secrets.

### After you report

- The maintainers aim to acknowledge a report within three business days and send
  updates until the issue is resolved.
- Coordinate public disclosure with the maintainers for up to 90 days, so that they
  can prepare a fix and an advisory. If an upstream fix or a complex investigation
  needs more time, the maintainers discuss the schedule with you.
- GitHub Security Advisories support private coordination, CVE requests, and
  publication. You can ask to be credited or to stay anonymous.
- Published advisories appear on the repository's
  [security advisories page](https://github.com/bobsled-inc/dogsled-core/security/advisories).

## Scope

The following kinds of reports are in scope:

- Credential disclosure.
- Unsafe command execution.
- Filesystem traversal.
- SQL injection.
- Server-side request forgery (SSRF) and redirect bypasses.
- Parser denial of service.
- Authorization failures.
- Supply-chain and release-integrity bugs.

A documented opt-in doesn't excuse an unsafe default or a bypass of the opt-in's
boundary.

Consider the following trust boundaries when you assess a finding:

- Reviewer commands that a project configures run local programs with the user's
  privileges, without a shell, and with an allowlisted set of environment variables.
- Treat integration and webhook YAML files from other people like code. Credential
  references require `auth_env_vars`, or `meta.yml` declarations in bundled
  integrations. Explicit host declarations can authorize only names in a supplied
  credential map or resolver.

## Release and dependency security

The following sections describe how releases are built, checked, approved, and
published, and how the maintainers manage dependencies. For the maintainer procedure,
see [Cutting a release](docs/releases.md).

### How a release starts

- The [Release workflow](.github/workflows/release.yml) runs only in
  `bobsled-inc/dogsled-core`, from `main`.
- A maintainer dispatches the workflow. When the `AUTO_RELEASE` repository variable is
  `on`, the [Release on merge workflow](.github/workflows/release-on-merge.yml) also
  dispatches it in `auto` mode after a pull request merges.
- The Release on merge trigger reads the merged pull request through the GitHub API,
  using code from the merge commit on `main`. It never checks out the pull request's
  head commit, and it has no access to secrets.
- The version increment comes from each merged pull request's Change Type. Maintainers
  can also choose an increment, or retry an existing immutable tag.

### What each release checks

The workflow builds one tarball that contains 15 internal packages, and then it does
the following:

- Checks the bundled third-party notices.
- Runs a clean installation and a smoke test that loads a CSV file into DuckDB and
  queries it.
- Records SHA-256 and SHA-512 integrity hashes and a CycloneDX software bill of
  materials (SBOM).
- Runs the dependency audit.

### How publication is protected

- A separate, protected job publishes the exact reviewed tarball with npm trusted
  publishing (OIDC). Public releases require provenance.
- The workflow rejects a release when the repository's visibility doesn't match the
  reviewed package access.
- Four jobs have the `id-token: write` permission, all with read-only repository
  access. The `publish` job uses it for npm trusted publishing. The `notify` and
  `release-status` jobs in `release.yml` and the `report` job in `release-health.yml`
  use it only to authenticate status messages; they check out no code and install no
  packages.
- Actions and the npm publishing client are pinned, and publishing jobs turn off
  package-manager caching.
- A successful publish, and a retry of a version that's already published, must match
  the reviewed tarball's registry integrity. Missing or mismatched integrity fails the
  release.
- Each successful release attaches the reviewed artifact report and the SBOM. Preview
  versions use the `preview` dist-tag and the GitHub prerelease flag.

### Approvals, environments, and tags

- Required reviewers in the `release-approval` environment approve each release before
  any tag is pushed. A rejection leaves no tag.
- Release environments are limited to `main`.
- A ruleset blocks updating and deleting `v*` tags. The ruleset doesn't limit who can
  create a tag: anyone with write access can push a new `v*` tag, but a tag alone
  publishes nothing.
- A `retry` accepts only a tag whose commit changes nothing but the package version on
  top of a commit on `main` (or the `0.1.0` commit on `main`), and it needs the same
  approval.
- npm's trusted publisher is bound to this repository, `release.yml`, and the
  `npm-release` environment.
- Preparation has read-only repository access. After approval, the install-free tag job
  runs in the `release-tag` environment, which is limited to `main` and has no
  reviewers, and pushes the verified tag with Git hooks turned off. Publication runs
  in the `npm-release` environment.

### Dependency audits

- `pnpm security:audit` queries the npm registry with the settings in `audit-ci.json`.
- CI runs the audit every Monday at 10:17 UTC, on pushes to `main`, on pull requests
  that change `package.json`, `pnpm-lock.yaml`, or `pnpm-workspace.yaml`, and on manual
  dispatch when the `dependency_audit` input is set. Release artifact checks also run
  it. The local gate, `pnpm precommit`, doesn't.

### Dependency updates

- Dependency updates wait for a 7-day minimum release age, except for owner-approved,
  exact-version security-fix exemptions that are listed in
  [Installed dependency security](docs/dependency-security.md).
- Weekly Dependabot updates for npm and GitHub Actions use the same cooldown, group
  minor and patch updates, and ignore semver-major updates. npm allows up to six open
  version-update pull requests, and GitHub Actions allows one.
- Each audit exception identifies an exact advisory and dependency path, explains
  whether the vulnerable code is reachable, and sets a review deadline.

### Local security checks

- `pnpm security:fast` is the offline gate for tracked secrets, privacy and naming
  rules, undeclared telemetry, registry policy, lifecycle scripts, and targeted
  security properties.
- `pnpm precommit` runs the normal build, code, and test gates.

### Release review

- Before publication, the maintainers review dependency licenses, the package
  inventory, and scanner evidence. Raw scanner reports stay in ignored local files.
- Release artifact reports include consumer audit dispositions. They're printed in the
  Actions logs, kept as Actions artifacts for seven days, and attached to GitHub
  releases with the SBOM.
