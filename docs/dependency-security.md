# Installed dependency security

This page explains how the maintainers audit the dependencies that
`npm install @bobsled-inc/dogsled` installs, what `npm audit` reports for such an
install, and the policies for dependency updates, release-age exemptions, and warehouse
drivers. It's for users who review audit results and for maintainers.

## Release audit

The npm release gate audits the packed package in the following clean consumer projects:

- One with every supported optional warehouse driver at its published minimum version.
- One with every driver at its latest version that the peer ranges and the 7-day
  release-age policy allow.

The gate derives the driver inventory from the internal workspace manifests. Both installs
use npm's `--before` cutoff, turn off lifecycle scripts, and inherit no workspace
overrides. The only exception is the exact-version release-age exemptions in
[Security-fix release-age exemptions](#security-fix-release-age-exemptions). npm can't
exempt a version from `--before`, so the audit pins each exempted version to its registry
tarball through consumer `overrides` and checks the installed integrity against the
registry. The gate verifies the installed driver versions, rejects internal packages that
npm resolves independently, and audits the resulting trees.

The staged AI manifest omits providers that are already inlined into its built output.
Otherwise, npm would install duplicate upstream providers with older transitive
`provider-utils` pins, despite the fixed code that Dogsled bundles. Required external
runtime dependencies stay declared, and the release smoke-tests the public imports.

### Findings and exceptions

High and critical advisories fail the release unless every installed dependency path
matches an unexpired exception in `scripts/security/consumer-exceptions.json`. Each
exception needs an exact advisory, package version, dependency path, reviewed parent SDK
versions, owner, evidence, review deadline, and one of the following statuses:

- `not_applicable`: Dogsled can't reach the vulnerable code, for example because it never
  calls the affected function or never passes it untrusted input.
- `accepted_risk`: Dogsled can reach the vulnerable code. Maintainers reviewed the impact
  and accept it until the review deadline, usually while a fixed version waits out the
  release-age policy.

An entry without a valid status fails the gate. The report lists each finding with its
advisory, actual installed path, owner, review deadline, and disposition:
`not_applicable`, `accepted_risk`, or `unhandled`. Only `unhandled` findings fail the
release, and an expired exception leaves its findings `unhandled`. Registry errors,
malformed reports, and missing dependency evidence fail closed.

Consumer lockfiles and npm explanations stay local release evidence. The release report
includes the audit dispositions. The workflow prints the report in the Actions log,
uploads it as an Actions artifact that GitHub keeps for seven days, and attaches it to
the GitHub release.

## What `npm audit` shows

These results are from November 23, 2026, with npm 11.8.0 on Node.js 24.13.1 and a package
packed from `main`, using the 7-day release-age cutoff and `--ignore-scripts`. New
releases or advisories can change them.

**A clean install** reports 6 moderate vulnerabilities and none that are high or critical.
All six rows come from one advisory, GHSA-w5hq-g745-h8pq in `uuid` versions earlier than
11.1.1. `@google-cloud/storage` 7.22.0, which Dogsled installs, brings in `uuid` 9.0.1
through `gaxios` 6.7.1 and `teeny-request` 9.0.0. The advisory concerns the `v3()`, `v5()`,
and `v6()` functions. In this tree, only `gaxios` and `teeny-request` load that `uuid`, and
they call only `v4()`. npm reports no fix, and `npm audit fix` changes nothing. The
workspace has a `uuid` override, so a source checkout resolves a fixed version, but
overrides don't apply to your install.

**With the Databricks driver** (`@databricks/sql` 2.4.0), npm also reports 5 high rows:
`@databricks/sql`, `proxy-agent`, `pac-proxy-agent`, `get-uri`, and `basic-ftp` 5.3.1. The
high advisory is GHSA-c475-qrg2-pj4r. `basic-ftp` also has two moderate advisories,
GHSA-5pm8-86m8-9m6r and GHSA-r4jh-29pc-gfqr. The driver builds its proxy agent, which is
the only path to `basic-ftp`, only when its `proxy` option is set, and Dogsled's adapters
never set it. For more information, see [Reviewed exceptions](#reviewed-exceptions). This
review doesn't cover your own code that uses the driver with a proxy.

npm offers to fix these rows with `npm audit fix --force`, which installs
`@databricks/sql` 1.5.0. Don't run it: Dogsled needs version 2.0.0 or later and stops
before it connects with an older driver. Without `--force`, `npm audit fix` changes
nothing.

## Routine version updates

Dependabot opens grouped minor and patch pull requests every Monday at 06:00 UTC: up to 6
for npm and 1 for GitHub Actions, with the same 7-day cooldown. This runs shortly before
the 06:17 UTC [daily release health check](#daily-release-health-check). Dependabot skips
semver-major updates, which maintainers make by hand.

Merged dependency pull requests carry the `dependencies` Change Type, which doesn't
release on its own; the next release includes them. A Dependabot pull request that must
release gets one `change-type: patch`, `change-type: minor`, or `change-type: major`
label. For more information, see [Cutting a release](releases.md).

Dependabot security-update pull requests stay turned on in the repository settings. When a
fix version is younger than the 7-day release age, its pull request passes after the
version is old enough, or the owner adds an exemption if the fix is urgent.

### Code vendored inside a dependency

`unpdf`, which the PDF parser bundles at build time, carries its own build of Mozilla's
pdf.js. pdf.js isn't in the lockfile, so Dependabot and the dependency audits see only
`unpdf`. The reviewed entry for `unpdf` in `scripts/release/embedded-notices.json` names
the pdf.js version, which the SBOM lists as an inlined component and a parser test
checks against the bundled code. It also pins the hash of the bundled file, so a new
`unpdf` version fails the third-party notices check until a maintainer reviews what it
carries and re-keys the entry.

pdf.js changes only when `unpdf` releases, usually a few weeks after pdf.js. Dependabot
proposes minor and patch versions of `unpdf` but not majors. No tool watches pdf.js for
advisories, so the release owner checks by hand, before each release and every Monday with
the weekly dependency review:

- Look up `pdfjs-dist` in the [GitHub Advisory Database](https://github.com/advisories?query=pdfjs-dist)
  and on [OSV](https://osv.dev/list?q=pdfjs-dist&ecosystem=npm), and read the
  [pdf.js security advisories](https://github.com/mozilla/pdf.js/security/advisories).
- Compare each affected range with the `vendored` version of `pdfjs-dist` recorded for
  `unpdf` in `scripts/release/embedded-notices.json`.
- When the recorded version is affected, update `unpdf` to a release that bundles a fixed
  pdf.js, or bundle `pdfjs-dist` directly in the same build step if `unpdf` doesn't ship
  one in time.

To update `unpdf`, change its catalog pin, rebuild, and re-key its entry in
`embedded-notices.json`: the hash of the bundled `dist/pdfjs.mjs`, the vendored pdf.js
version, and the reviewed licence files. The third-party notices check and the parser's
version test fail until all three match.

## Security-fix release-age exemptions

pnpm installs only versions that were published at least 7 days earlier
(`minimumReleaseAge: 10080` minutes), and the clean consumer audits use the same cutoff.
The owner lowered the release age from 21 to 7 days on November 9, 2026. Major JavaScript
projects use 1 to 8 days, 7 days is the common strict value, Yarn's default is 7 days, and
known npm hijacks were pulled within hours. The release age is never lowered further
without an owner decision.

The only exception is a published security fix for an advisory that affects Dogsled. The
owner can exempt that exact version (`name@version`, never a name or a pattern) in
`minimumReleaseAgeExclude`. Before approval, check the following:

- The release comes from the package's usual publisher.
- Its registry signature verifies, and so does its provenance where the package publishes
  one.
- It has no install scripts.
- Its diff matches the release notes.

This section lists each active exemption in a table with the columns Package@version,
Advisories fixed, Published, Remove after, and Evidence. A structural test and
`pnpm deps:expiries` read the package from the first column and the removal date from
the fourth. Remove each entry after it meets the normal release age.

The structural test warns when an entry reaches its removal date and fails after a 3-day
grace period, so that the cleanup pull request can merge before CI fails. It also fails
when an entry isn't an exact version or is missing from the table. `pnpm deps:expiries`
lists the upcoming expiry dates of the exemptions, the `audit-ci.json` allowlist, and the
consumer exceptions. The Release workflow runs it early so that an expired entry fails
the run quickly.

The following table lists the active exemption:

| Package@version     | Advisories fixed                                              | Published                | Remove after             | Evidence                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------- | ------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cross-spawn@7.1.2` | GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f | 2026-11-29T03:57:00.653Z | 2026-12-06T03:57:00.653Z | Owner approved on 2026-12-01. Same npm publisher as 7.0.6. `npm audit signatures` verified the registry signature. The release has no registry install hooks. Published runtime files match the upstream tag and the changes match the release notes. |

The three previous entries (`body-parser@2.4.0`, `fast-uri@3.1.9`, and
`follow-redirects@1.16.2`) met the 7-day release age, and maintainers removed them on
November 9, 2026.

## Driver security minimums

The following table lists the minimum version of each optional driver and the reason for
it:

| Driver                   | Minimum  | Reason                                                                                                                                    |
| ------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `mysql2`                 | 3.22.0   | GHSA-3f6p-5ww8-9rcr authentication downgrade fix                                                                                          |
| `snowflake-sdk`          | 3.4.0    | Driver credential/logging fixes and TOML 5 minimum                                                                                        |
| `pg`                     | 8.4.0    | Removes pinned vulnerable semver 4.3.2 (GHSA-c2qf-rxjj-qqgw)                                                                              |
| `@databricks/sql`        | 2.0.0    | Uses thrift ^0.23.0, fixing GHSA-r67j-r569-jrwp and GHSA-526f-jxpj-jmg2                                                                   |
| `@google-cloud/bigquery` | 8.1.1    | Reviewed auth chain avoids old gtoken/google-p12-pem/node-forge (GHSA-86w9-cpqp-85rv)                                                     |
| `@aws-sdk/client-s3`     | 3.1017.0 | Reviewed Node driver avoids the old retry dependency's React Native tooling peer chain, including vulnerable braces (GHSA-vfj7-8cjw-p6xm) |

Install these versions or later supported versions. When Dogsled's driver version check
finds a missing, unverifiable, prerelease, or older driver, the command stops before it
creates a connection. Snowflake extraction uses the Snowflake SQL API and needs no driver.
Injected test adapters stay credential-free. Databricks 1.x isn't supported: install 2.x
before you use Databricks. Native addons still need their usual platform installation.

Snowflake 3.4.0 requires `toml ^5.0.0`. This floor fixes the older TOML advisories
GHSA-82x6-q7mm-w9cf and GHSA-v5mp-jgw5-2x6j. TOML 5.0.1 fixes three newer high
advisories. A workspace override pins it, and both clean consumer trees resolve it within
Snowflake's range.

The exact versions of other dependencies are in `pnpm-workspace.yaml`. The catalog pins
undici for Dogsled's own HTTP clients, Zod for every package and the npm bundle, and the
Model Context Protocol (MCP) SDK for the extractor and the published package. The `undici@7`, `undici@6`, `toml`,
`dompurify`, and `body-parser` overrides cover the Turbopuffer, AI SDK, Snowflake, Mermaid,
and MCP SDK copies in the workspace. The `axios` and `follow-redirects` overrides pin the
copies that Snowflake and other packages use. Overrides don't reach the clean consumer
trees, which resolve current versions within each package's range.

The published Dogsled manifest leaves optional drivers optional and doesn't promote the
internal peer declarations. Otherwise, npm could refuse to install Dogsled in a project
that pins an old driver for unrelated work. The bundled internal manifests declare only
other bundled packages. npm treats any other dependency or peer that they declare as part
of the bundle when it installs them under Dogsled, as in a global install, and leaves
that dependency's folder empty. The top-level manifest declares every external runtime
dependency instead. Dogsled doesn't force missing drivers into the project. For the driver version check,
see [Driver security minimums](#driver-security-minimums).

## Reviewed exceptions

The owner of each entry is the security and release maintainers. Review an entry again
when a driver changes its dependency tree or its integration behavior, even before the
deadline. These exceptions describe Dogsled's adapters, not arbitrary direct use of the
SDKs.

- **Databricks SQL > proxy-agent > pac-proxy-agent > get-uri > basic-ftp 5.3.1:**
  GHSA-c475-qrg2-pj4r affects how `Client.list()` parses FTP directory listings. In
  Databricks SQL 2.0.0, 2.2.0, 2.3.0, and 2.4.0,
  `dist/connection/connections/HttpConnection.js#getAgent` uses plain HTTP and HTTPS
  agents unless the caller supplies `options.proxy`. The loader destination, the
  `load check` command, and the connections runner pass only the host, path, and token.
  Regression tests assert those exact options and the absence of `proxy`, so the PAC and
  FTP path can't receive input through these adapters. Maintainers re-reviewed this entry
  on November 13, 2026. On November 23, 2026, no supported driver had a fix: `get-uri`
  8.0.2 uses a fixed `basic-ftp`, but every Databricks SQL 2.x release requires
  `proxy-agent` ^6.3.1, whose `get-uri` 6 requires `basic-ftp` ^5. Review by December
  20, 2026. Databricks SQL 3.0.0 keeps the same proxy path, and its `engines`
  field excludes Node.js 24.0 through 24.22.0, which Dogsled supports. The optional peer
  ranges are therefore capped at `>=2.0.0 <3` until maintainers decide to support 3.x.
- **Snowflake and Tedious > Azure Identity > MSAL Node:** GHSA-xcx6-jx8p-x3h5 is resolved.
  Azure Identity 4.14.1, published on October 29, 2026, and eligible under the release age
  since November 5, 2026, uses the fixed MSAL Node ^7.1.0. A workspace override pins it,
  and the lockfile resolves `@azure/msal-node@7.1.2`. Maintainers removed the MSAL entries
  from `audit-ci.json` and `consumer-exceptions.json`.

The `tedious > sprintf-js` advisory is moderate. Tedious uses literal format strings, so
remote values can't set precision specifiers. It needs no exception at the high
threshold. No generic package-name or severity exception exists. New dependency paths and
expired exceptions block the release.

## Daily release health check

A scheduled GitHub Actions workflow, `release-health.yml`, runs once a day at 06:17 UTC.
It looks for expired exemptions, approaching deadlines, and consumer audit failures, and
fails the job when something needs attention.

GitHub turns off scheduled workflows in a public repository after 60 days without
repository activity. That stops this check and the weekly dependency audit in `ci.yml`.
If it happens, re-enable the schedules on the repository's Actions tab, or dispatch the
workflows manually.

### What it checks

The workflow checks the following:

- **Expired exemptions:** versions in `minimumReleaseAgeExclude` whose documented removal
  date has passed.
- **Approaching deadlines:** `audit-ci` allowlist entries and consumer-exception review
  deadlines within seven days.
- **Consumer audit:** the same code that `security:release` uses. It builds the packed
  tarball, installs it in clean consumer projects with every supported driver
  combination, and audits the resulting trees. The audit runs twice:
  - **Current cutoff:** catches failures that would block a release today.
  - **3-day look-ahead:** catches driver or transitive versions that are about to age into
    the release window, before they break a release.

### Consumer finding classification

The health check classifies each unhandled consumer audit finding as one of the following:

- **Stale exception:** a consumer exception exists for the same advisory, package,
  version, and path, but its `parentVersions` doesn't include the version that the
  consumer tree resolves. This happens when an optional driver publishes a new version
  that pulls in the same transitive tree. The report names the exact exception and the
  parent version to add.
- **New finding:** no matching exception exists. The report includes the advisory,
  package, version, and severity. A person writes the exception or the fix.

### Settings

The `RELEASE_HEALTH` repository variable controls the workflow:

| Value          | Effect                                                                   |
| -------------- | ------------------------------------------------------------------------ |
| `off` or unset | The workflow exits immediately.                                          |
| `on`           | The full health check runs. The job fails on expired or unhandled items. |

The workflow also uses the following settings:

- `HUSKY_ORIGIN`: the base URL of Husky, the maintainers' notification service, read from
  a secret or, without one, from the repository variable. When it's unset, the workflow
  writes the report to the step summary and uploads it as an artifact, but doesn't send
  it.
- No Slack tokens or GitHub App tokens. The audit job, which runs third-party code, has
  only `contents: read`. A separate report job holds `id-token: write` to mint the OIDC
  token for Husky, and runs no third-party code. Husky posts the Slack messages.

### Husky hand-off

The health check builds a `health-report.json` file in the Husky contract schema (v1):
typed findings with only validated fields, such as npm package names, semver versions,
GHSA IDs, ISO dates, and paths from a fixed allowlist of files. No free text from the
registry or the audit output reaches the report.

When `HUSKY_ORIGIN` is set, the workflow requests a GitHub OIDC token with the audience
`husky` and sends the report to Husky. Husky verifies the token, posts maintainer
messages, and can open a draft pull request with a fix for any kind of finding. A person
still reviews and merges the fix. Deadline, exception, compatibility, and
security-reachability decisions need explicit human approval.

The audit job, which runs third-party dependency code during install, build, and consumer
installs, builds the report content. The report job sends it unchanged, so a malicious
dependency could forge report content. The following limits bound that risk:

- Husky's schema validation, with strict field patterns and a fixed allowlist of files.
- A cap of 50 findings for each report.
- Fix pull requests open as drafts.
- The CODEOWNERS requirement on the target files in the ruleset for the `main` branch.

### Code

The scripts are in `scripts/deps/`:

- `health-findings.mjs`: pure functions for classification, validation, and building
  contract findings.
- `health-check.mjs`: the CLI entry point. It reads expiry dates, builds the report, and
  sends it to Husky.
- `consumer-check.mjs`: builds the tarball, runs the consumer audit, and classifies the
  findings.
