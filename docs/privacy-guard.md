# Privacy guard

The privacy guard keeps personal data, private links, and infrastructure identifiers out
of this public repository. This page explains what the guard checks and how to handle a
finding. It's for contributors and maintainers.

## Run the guard

Run the guard before you submit a change:

```bash
pnpm guard:privacy
```

The guard scans the tracked text files, including SVG files and `pnpm-lock.yaml`. When
it finds something, it reports the rule and the file and line, and never prints the
matched value.

The guard doesn't inspect binary files, such as images and PDFs, and it can't prove that
data is anonymous. Review new PDFs, images, and datasets separately.

## Rules

The guard applies the following rules:

| Rule                      | What it finds                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `email-address`           | Email addresses outside the reserved example domains, GitHub no-reply addresses, and reviewed exceptions.                           |
| `personal-machine-path`   | Personal home folders on macOS, Linux, and Windows. Generic names, such as `me`, `user`, and `runner`, are allowed.                 |
| `artifact-registry`       | Private Artifact Registry hosts.                                                                                                    |
| `vercel-preview-host`     | Vercel preview deployment hosts.                                                                                                    |
| `clickhouse-cloud-host`   | ClickHouse Cloud service hosts.                                                                                                     |
| `managed-service-host`    | Snowflake, Supabase, MongoDB Atlas, Amazon RDS, Amazon Redshift, Azure SQL, and Databricks hosts.                                   |
| `neon-host`               | Neon database hosts.                                                                                                                |
| `hosted-consumer-wording` | Names of hosted products that consume Dogsled, including names that wrap across lines in comments or appear in serialized text.     |
| `dogsled-subdomain`       | Private application subdomains.                                                                                                     |
| `operator-host`           | Operator application and telemetry endpoints.                                                                                       |
| `gcloud-project-url`      | Google Cloud URLs that contain a project ID.                                                                                        |
| `linear-link`             | Linear workspace links. Public Linear API, Model Context Protocol (MCP), and documentation URLs are allowed.                        |
| `notion-link`             | Notion workspace and page links.                                                                                                    |
| `slack-archive-link`      | Slack message archive links.                                                                                                        |
| `private-github-repo`     | Links to the organization's GitHub repositories other than `dogsled-core`.                                                          |
| `ticket-id-in-source`     | Identifiers shaped like ticket IDs in runtime source under `src/` folders. Standard prefixes, such as `ISO` and `RFC`, are allowed. |

## Write examples that pass

Use reserved example domains, such as `example.com`, and synthetic values in
documentation and fixtures. For host names of managed services, follow these rules:

- The `clickhouse-cloud-host` and `managed-service-host` rules allow `example` as the
  first label of a host name. For example, write
  `example.us-central1.gcp.clickhouse.cloud` for ClickHouse.
- Databricks workspace examples can also use `dbc-example` or `adb-example` as the first
  label.
- The public ClickHouse API and console hosts are allowed.

## Exceptions

Exact exceptions belong in `scripts/guards/privacy-exceptions.json`, and only for the
`email-address` rule. Each exception names the rule, the exact files, the exact email
addresses, and a reason of at least 12 characters. File paths are relative and can't
contain wildcards or `..`.

## Baseline

The guard compares its counts for each rule and area with
`scripts/guards/privacy-baseline.json`, and fails when a count rises. Keep the committed
baseline at zero. After you remove findings, run `pnpm guard:privacy --update` to lower
the baseline; the update refuses to run when any count rose.

When you change a rule, add regression coverage in `tests/unit/guard-privacy.test.mjs`.
