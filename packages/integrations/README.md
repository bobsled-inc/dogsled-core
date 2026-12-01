# @bobsled-inc/integrations

The `@bobsled-inc/integrations` package is Dogsled's library of ready-made
integrations for APIs, Model Context Protocol (MCP) servers, and databases. Each
integration has a transport file, display metadata, and a resource file for each
endpoint. The package also provides the query catalog for resources that support
filtered queries. This page describes the package for contributors. To use the library
in a project, see
[Use library integrations](../../docs/guides/use-library-integrations.md).

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own, so applications import it from `@bobsled-inc/dogsled/integrations` and
`@bobsled-inc/dogsled/integrations/catalog`.

## Where it fits

The `dogsled integrations` commands list and scaffold integrations from this library,
and `dogsled extract` runs them. `@bobsled-inc/models` generates the source and staging
models of its bundles from these resources. At run time, the package reads the sources
from an embedded snapshot, `src/builtin-sources/generated-data.ts`, not from the
`sources/` folder.

## Use an integration

To list, inspect, and scaffold library integrations, run the following commands:

```bash
# List available integrations
dogsled integrations list

# Filter by category
dogsled integrations list --category developer-tools

# View integration details
dogsled integrations show github

# View a specific resource spec
dogsled integrations show github repos

# Scaffold into your project
dogsled integrations init github
dogsled integrations init github --resources repos,issues
```

## Add an integration

To add an integration to the library, follow these steps. The `add-integration` skill
automates the same workflow.

1. Find the API's OpenAPI document, or plan to write the YAML by hand.
1. Generate the specs into a staging folder:

   ```bash
   dogsled extract generate SPEC_URL --integration NAME --directory STAGING_DIR
   ```

   Replace the following:

   - `SPEC_URL`: the path or HTTPS URL of the OpenAPI document.
   - `NAME`: the integration name, in lowercase `snake_case`.
   - `STAGING_DIR`: a folder outside the repository, such as `/tmp/staging`.

1. Review the generated files and resolve every `# REVIEW:` marker.
1. Create `meta.yml` with the display information and authentication setup.
1. Move the files to `sources/NAME/` and convert them to the library format. The
   generator writes a `spec_version: '1'` integration file and resource files that
   repeat `spec_version` and `integration`:

   - Rename the integration file to `source.yml`, set `spec_version: '2'`, and turn
     its `transport` into a `transports` list whose entry has an `id`.
   - Remove `spec_version` and `integration` from each resource file. Resources
     inherit both from `source.yml`.

1. Rebuild the package. The `build` script first regenerates
   `src/builtin-sources/generated-data.ts`, the embedded snapshot of the sources, and
   the `dogsled` CLI reads the built package:

   ```bash
   pnpm --filter @bobsled-inc/integrations build
   ```

   Commit the regenerated snapshot. To regenerate it without building, run
   `pnpm --filter @bobsled-inc/integrations generate:sources`.

1. Run the checks in the following order:

   ```bash
   dogsled extract validate NAME
   dogsled extract verify NAME
   dogsled extract verify NAME --mock
   pnpm --filter @bobsled-inc/integrations test:unit
   ```

## Directory layout

Each integration has the following files:

```text
sources/NAME/
├── source.yml            # Transport config (base URL, auth, retry)
├── meta.yml              # Display metadata (name, category, tags, auth setup)
└── resources/
    ├── RESOURCE.yml    # Extraction spec for one API endpoint
    └── ...
```

## Quality bar

CI checks every integration as follows:

- **Schema validation:** `source.yml`, `meta.yml`, and every resource file parse
  against the Zod schemas.
- **Structural checks:** required files are present, names are consistent, and
  nothing is duplicated.
- **Quality checks:** no `# REVIEW:` markers remain, primary keys and descriptions
  are defined, and URLs use HTTPS.

## Library API

The package exports functions to list, read, search, and query integrations. Code in
this repository imports them from `@bobsled-inc/integrations`, and applications import
them from `@bobsled-inc/dogsled/integrations`:

```typescript
import {
  listIntegrations,
  getIntegration,
  getResources,
  buildQueryCapabilitiesManifest,
  getQuerySpec,
  listQueryResources,
  queryResources,
  searchIntegrations,
} from '@bobsled-inc/integrations';

const integrations = listIntegrations();
const github = getIntegration('github');
const resources = getResources('github');
const queryable = listQueryResources();
const capabilities = buildQueryCapabilitiesManifest();
const githubIssues = getQuerySpec('github', 'issues');
const openIssues = await queryResources.github.issues.list({
  input: { owner: 'bobsled-inc', repo: 'dogsled-core' },
  filter: { state: 'open', updated_at: { $gte: '2026-04-01T00:00:00Z' } },
  limit: 25,
});
const results = searchIntegrations('git');
```

## Query resources

You can discover and call free resources that declare a `query:` block through this
package. `queryResources.*` is the typed interface for a few common resources, and
`queryIntegrationResource(integration, resource, opts)` works for the other resources
in the query catalog. `filter` uses a MongoDB-compatible syntax. Resources that only
search use the same functions with the `search` option.

The query catalog leaves out billable resources. To call one, a server loads the
validated integration and resource from its project and calls `queryResource()` from
`@bobsled-inc/dogsled/resources` with an `authorizeBillable` callback. Paid calls,
including Exa web search, stay blocked until the host application approves them.

### Discover queryable resources

To list the queryable resources and read one resource's query spec, call the
following functions:

```typescript
import { getQuerySpec, listQueryResources } from '@bobsled-inc/integrations';

const queryable = listQueryResources();
const stripeProducts = getQuerySpec('stripe', 'products');
const stripePaymentMethods = getQuerySpec('stripe', 'payment_methods');
```

### Use a typed wrapper

A typed wrapper gives the filter fields and the returned records TypeScript types:

```typescript
import { queryResources } from '@bobsled-inc/integrations';

const activeProducts = await queryResources.stripe.products.list({
  filter: {
    active: true,
    created: { $gte: 1711929600 },
  },
  limit: 25,
});
```

### Use the generic helper

For a resource without a typed wrapper, use `queryIntegrationResource`:

```typescript
import { queryIntegrationResource } from '@bobsled-inc/integrations';

const cardPaymentMethods = await queryIntegrationResource('stripe', 'payment_methods', {
  filter: {
    customer: 'cus_123',
    type: 'card',
  },
  limit: 25,
});
```

A filter value that is a scalar means `$eq`. The filter syntax supports `$eq`, `$ne`,
`$gt`, `$gte`, `$lt`, `$lte`, `$contains`, and `$not` with a scalar value, and `$in`
with a non-empty array. You can write an operator with or without the `$`. Each
resource accepts only the fields and operators that its `query.filters` declares; the
[query capability table](#query-capability-table) lists them. The following table shows
how filters are read:

| Shape                                              | Meaning                                  |
| -------------------------------------------------- | ---------------------------------------- |
| `{ state: 'open' }`                                | `state $eq 'open'`                       |
| `{ state: { eq: 'open' } }`                        | `state $eq 'open'`                       |
| `{ state: { $eq: 'open' } }`                       | `state $eq 'open'`                       |
| `{ name: { $contains: 'ops' } }`                   | `name $contains 'ops'`                   |
| `{ updated_at: { $gte: '2026-04-01T00:00:00Z' } }` | `updated_at $gte '2026-04-01T00:00:00Z'` |
| `{ status: { $ne: 'closed' } }`                    | `status $ne 'closed'`                    |

All filters in the same object must match. The syntax doesn't support OR, nested
paths, projection, or other operators, such as `$regex`. Resources that only search
use the same functions with `search`, for example
`queryResources.jira.searchIssues.list({ search: 'project = FOO' })` or
`queryIntegrationResource('jira', 'search_issues', { search: 'project = FOO' })`.

To give a coding agent a machine-readable list of what each resource supports,
generate the capabilities manifest:

```bash
pnpm --filter @bobsled-inc/integrations render:query-capabilities
```

To check query filter enums against the provider input enums that they bind to, run
the static enum guard:

```bash
pnpm --filter @bobsled-inc/integrations guard:query-enums
```

The guard checks only these static enums. It has no recorded provider rejections to
test against, and its report says so.

### Query capability table

The following table lists every resource in the query catalog. The **Source** column
names the integration. A generator writes the table, and a test fails when the two
differ. To update the table, run
`pnpm --filter @bobsled-inc/integrations render:query-table` and paste the output
between the markers.

<!-- query-capability-table:start -->

| Source         | Resource                                | Filters (field · ops · enum)                                                                                                                                                                                                                                                                                              | Search                    | Client surface                                                                           |
| -------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------- |
| asana          | get_projects                            | archived · $eq                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('asana', 'get_projects', ...)`                                 |
| bamboohr       | list_time_off_requests                  | id · $eq; employee_id · $eq                                                                                                                                                                                                                                                                                               | —                         | `queryIntegrationResource('bamboohr', 'list_time_off_requests', ...)`                    |
| bamboohr       | list_whos_out                           | end · $eq; start · $eq                                                                                                                                                                                                                                                                                                    | —                         | `queryIntegrationResource('bamboohr', 'list_whos_out', ...)`                             |
| bigquery       | query_results                           | —                                                                                                                                                                                                                                                                                                                         | sql                       | `queryIntegrationResource('bigquery', 'query_results', ...)`                             |
| brex           | list_expenses                           | payment_posted_at · $gte/$lte; purchased_at · $gte/$lte; updated_at · $gte/$lte                                                                                                                                                                                                                                           | —                         | `queryIntegrationResource('brex', 'list_expenses', ...)`                                 |
| brex           | list_users                              | email · $eq; remote_display_id · $eq                                                                                                                                                                                                                                                                                      | —                         | `queryIntegrationResource('brex', 'list_users', ...)`                                    |
| calendly       | activity_log                            | occurred_at · $gte/$lte                                                                                                                                                                                                                                                                                                   | —                         | `queryIntegrationResource('calendly', 'activity_log', ...)`                              |
| calendly       | get_event_types                         | active · $eq; admin_managed · $eq                                                                                                                                                                                                                                                                                         | —                         | `queryResources.calendly.getEventTypes`                                                  |
| calendly       | get_organization_memberships            | organization · $eq                                                                                                                                                                                                                                                                                                        | —                         | `queryIntegrationResource('calendly', 'get_organization_memberships', ...)`              |
| calendly       | get_scheduled_events                    | start_time · $gte/$lte; status · $eq · active/canceled                                                                                                                                                                                                                                                                    | —                         | `queryIntegrationResource('calendly', 'get_scheduled_events', ...)`                      |
| calendly       | get_user_availability_schedules         | user · $eq                                                                                                                                                                                                                                                                                                                | —                         | `queryIntegrationResource('calendly', 'get_user_availability_schedules', ...)`           |
| calendly       | get_webhooks                            | scope · $eq · organization/user; user · $eq                                                                                                                                                                                                                                                                               | —                         | `queryIntegrationResource('calendly', 'get_webhooks', ...)`                              |
| clickup        | get_filtered_team_tasks                 | parent · $eq                                                                                                                                                                                                                                                                                                              | —                         | `queryIntegrationResource('clickup', 'get_filtered_team_tasks', ...)`                    |
| clickup        | get_folderless_lists                    | archived · $eq                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('clickup', 'get_folderless_lists', ...)`                       |
| clickup        | get_lists                               | archived · $eq                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('clickup', 'get_lists', ...)`                                  |
| clickup        | get_spaces                              | archived · $eq                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('clickup', 'get_spaces', ...)`                                 |
| cloudflare     | accounts_list_accounts                  | name · $eq                                                                                                                                                                                                                                                                                                                | —                         | `queryIntegrationResource('cloudflare', 'accounts_list_accounts', ...)`                  |
| cloudflare     | dns_records_for_a_zone_list_dns_records | name · $eq; type · $eq · A/AAAA/CNAME/MX/NS/PTR/SRV/TXT                                                                                                                                                                                                                                                                   | —                         | `queryIntegrationResource('cloudflare', 'dns_records_for_a_zone_list_dns_records', ...)` |
| cloudflare     | zones_get                               | name · $eq; status · $eq · initializing/pending/active/moved                                                                                                                                                                                                                                                              | —                         | `queryIntegrationResource('cloudflare', 'zones_get', ...)`                               |
| cloudflare     | zones_list_page_rules                   | status · $eq · active/disabled                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('cloudflare', 'zones_list_page_rules', ...)`                   |
| confluence     | get_audit_records                       | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('confluence', 'get_audit_records', ...)`                       |
| customer_io    | activities                              | customer_id · $eq; type · $eq                                                                                                                                                                                                                                                                                             | —                         | `queryIntegrationResource('customer_io', 'activities', ...)`                             |
| customer_io    | messages                                | action_id · $eq; campaign_id · $eq; newsletter_id · $eq; type · $eq · email/webhook/twilio/whatsapp/slack/push/in_app                                                                                                                                                                                                     | —                         | `queryIntegrationResource('customer_io', 'messages', ...)`                               |
| datadog        | list_events                             | priority · $eq · normal/low                                                                                                                                                                                                                                                                                               | —                         | `queryIntegrationResource('datadog', 'list_events', ...)`                                |
| datadog        | list_monitors                           | name · $eq                                                                                                                                                                                                                                                                                                                | —                         | `queryIntegrationResource('datadog', 'list_monitors', ...)`                              |
| datadog        | list_slos                               | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('datadog', 'list_slos', ...)`                                  |
| facebook_pages | page_insights                           | period · $eq                                                                                                                                                                                                                                                                                                              | —                         | `queryIntegrationResource('facebook_pages', 'page_insights', ...)`                       |
| github         | branches                                | protected · $eq                                                                                                                                                                                                                                                                                                           | —                         | `queryResources.github.branches`                                                         |
| github         | check_runs                              | app_id · $eq; status · $eq · queued/in_progress/completed                                                                                                                                                                                                                                                                 | —                         | `queryIntegrationResource('github', 'check_runs', ...)`                                  |
| github         | commits                                 | sha · $eq                                                                                                                                                                                                                                                                                                                 | —                         | `queryIntegrationResource('github', 'commits', ...)`                                     |
| github         | dependency_graph_manifests              | repository_id · $eq                                                                                                                                                                                                                                                                                                       | —                         | `queryIntegrationResource('github', 'dependency_graph_manifests', ...)`                  |
| github         | deployments                             | environment · $eq                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('github', 'deployments', ...)`                                 |
| github         | issues                                  | state · $eq · open/closed; updated_at · $gte                                                                                                                                                                                                                                                                              | —                         | `queryResources.github.issues`                                                           |
| github         | milestones                              | state · $eq · open/closed/all                                                                                                                                                                                                                                                                                             | —                         | `queryIntegrationResource('github', 'milestones', ...)`                                  |
| github         | pull_requests                           | state · $eq · open/closed/all                                                                                                                                                                                                                                                                                             | —                         | `queryResources.github.pullRequests`                                                     |
| github         | workflow_runs                           | status · $eq · completed/in_progress/queued/requested/waiting/pending                                                                                                                                                                                                                                                     | —                         | `queryIntegrationResource('github', 'workflow_runs', ...)`                               |
| google_sheets  | batch_values                            | major_dimension · $eq                                                                                                                                                                                                                                                                                                     | —                         | `queryIntegrationResource('google_sheets', 'batch_values', ...)`                         |
| hubspot        | owners                                  | email · $eq                                                                                                                                                                                                                                                                                                               | —                         | `queryIntegrationResource('hubspot', 'owners', ...)`                                     |
| instagram      | account_insights                        | period · $eq                                                                                                                                                                                                                                                                                                              | —                         | `queryIntegrationResource('instagram', 'account_insights', ...)`                         |
| jira           | boards                                  | name · $contains; type · $eq · scrum/kanban/simple                                                                                                                                                                                                                                                                        | —                         | `queryIntegrationResource('jira', 'boards', ...)`                                        |
| jira           | find_users                              | account_id · $eq                                                                                                                                                                                                                                                                                                          | —                         | `queryIntegrationResource('jira', 'find_users', ...)`                                    |
| jira           | search_fields                           | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('jira', 'search_fields', ...)`                                 |
| jira           | search_issues                           | —                                                                                                                                                                                                                                                                                                                         | JQL                       | `queryResources.jira.searchIssues`                                                       |
| jira           | search_projects                         | expand · $eq                                                                                                                                                                                                                                                                                                              | —                         | `queryIntegrationResource('jira', 'search_projects', ...)`                               |
| jira           | search_statuses                         | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('jira', 'search_statuses', ...)`                               |
| linear         | comments_graphql                        | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'comments_graphql', ...)`                            |
| linear         | cycles_graphql                          | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'cycles_graphql', ...)`                              |
| linear         | documents_graphql                       | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'documents_graphql', ...)`                           |
| linear         | issues_graphql                          | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'issues_graphql', ...)`                              |
| linear         | labels_graphql                          | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'labels_graphql', ...)`                              |
| linear         | project_labels_graphql                  | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'project_labels_graphql', ...)`                      |
| linear         | projects_graphql                        | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'projects_graphql', ...)`                            |
| linear         | teams_graphql                           | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'teams_graphql', ...)`                               |
| linear         | users_graphql                           | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'users_graphql', ...)`                               |
| linear         | workflow_states_graphql                 | updated_at · $gte                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('linear', 'workflow_states_graphql', ...)`                     |
| notion         | pages_rest                              | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('notion', 'pages_rest', ...)`                                  |
| pagerduty      | list_services                           | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('pagerduty', 'list_services', ...)`                            |
| pagerduty      | list_users                              | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('pagerduty', 'list_users', ...)`                               |
| pipedrive      | get_activities                          | type · $eq; user_id · $eq                                                                                                                                                                                                                                                                                                 | —                         | `queryIntegrationResource('pipedrive', 'get_activities', ...)`                           |
| pipedrive      | get_deals                               | stage_id · $eq; status · $eq · open/won/lost/deleted                                                                                                                                                                                                                                                                      | —                         | `queryIntegrationResource('pipedrive', 'get_deals', ...)`                                |
| pipedrive      | get_stages                              | pipeline_id · $eq                                                                                                                                                                                                                                                                                                         | —                         | `queryIntegrationResource('pipedrive', 'get_stages', ...)`                               |
| posthog        | events                                  | timestamp · $gte/$lte; event · $eq                                                                                                                                                                                                                                                                                        | —                         | `queryIntegrationResource('posthog', 'events', ...)`                                     |
| posthog        | feature_flags                           | evaluation_runtime · $eq · both/client/server                                                                                                                                                                                                                                                                             | —                         | `queryIntegrationResource('posthog', 'feature_flags', ...)`                              |
| posthog        | projects                                | —                                                                                                                                                                                                                                                                                                                         | provider_search           | `queryIntegrationResource('posthog', 'projects', ...)`                                   |
| sentry         | list_an_organization_s_issues           | —                                                                                                                                                                                                                                                                                                                         | sentry_issue_query        | `queryIntegrationResource('sentry', 'list_an_organization_s_issues', ...)`               |
| sentry         | list_an_organization_s_releases         | —                                                                                                                                                                                                                                                                                                                         | sentry_release_prefix     | `queryIntegrationResource('sentry', 'list_an_organization_s_releases', ...)`             |
| sentry         | list_your_organizations                 | —                                                                                                                                                                                                                                                                                                                         | sentry_organization_query | `queryIntegrationResource('sentry', 'list_your_organizations', ...)`                     |
| servicenow     | change_requests                         | —                                                                                                                                                                                                                                                                                                                         | servicenow_sysparm_query  | `queryIntegrationResource('servicenow', 'change_requests', ...)`                         |
| servicenow     | cmdb_ci                                 | —                                                                                                                                                                                                                                                                                                                         | servicenow_sysparm_query  | `queryIntegrationResource('servicenow', 'cmdb_ci', ...)`                                 |
| servicenow     | groups                                  | —                                                                                                                                                                                                                                                                                                                         | servicenow_sysparm_query  | `queryIntegrationResource('servicenow', 'groups', ...)`                                  |
| servicenow     | incidents                               | —                                                                                                                                                                                                                                                                                                                         | servicenow_sysparm_query  | `queryIntegrationResource('servicenow', 'incidents', ...)`                               |
| servicenow     | problems                                | —                                                                                                                                                                                                                                                                                                                         | servicenow_sysparm_query  | `queryIntegrationResource('servicenow', 'problems', ...)`                                |
| servicenow     | users                                   | —                                                                                                                                                                                                                                                                                                                         | servicenow_sysparm_query  | `queryIntegrationResource('servicenow', 'users', ...)`                                   |
| slack          | thread_replies                          | channel_id · $eq; ts · $eq                                                                                                                                                                                                                                                                                                | —                         | `queryIntegrationResource('slack', 'thread_replies', ...)`                               |
| snowflake      | query_results                           | —                                                                                                                                                                                                                                                                                                                         | sql                       | `queryIntegrationResource('snowflake', 'query_results', ...)`                            |
| stripe         | application_fees                        | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'application_fees', ...)`                            |
| stripe         | balance_transactions                    | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'balance_transactions', ...)`                        |
| stripe         | charges                                 | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'charges', ...)`                                     |
| stripe         | checkout_sessions                       | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'checkout_sessions', ...)`                           |
| stripe         | coupons                                 | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'coupons', ...)`                                     |
| stripe         | credit_notes                            | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'credit_notes', ...)`                                |
| stripe         | customers                               | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryResources.stripe.customers`                                                        |
| stripe         | disputes                                | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'disputes', ...)`                                    |
| stripe         | events                                  | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'events', ...)`                                      |
| stripe         | invoices                                | created · $gte; customer · $eq; status · $eq; subscription · $eq                                                                                                                                                                                                                                                          | —                         | `queryResources.stripe.invoices`                                                         |
| stripe         | payment_intents                         | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'payment_intents', ...)`                             |
| stripe         | payment_methods                         | customer · $eq; type · $eq                                                                                                                                                                                                                                                                                                | —                         | `queryIntegrationResource('stripe', 'payment_methods', ...)`                             |
| stripe         | payouts                                 | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'payouts', ...)`                                     |
| stripe         | plans                                   | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'plans', ...)`                                       |
| stripe         | prices                                  | active · $eq; created · $gte; product · $eq; type · $eq                                                                                                                                                                                                                                                                   | —                         | `queryResources.stripe.prices`                                                           |
| stripe         | products                                | active · $eq; created · $gte                                                                                                                                                                                                                                                                                              | —                         | `queryResources.stripe.products`                                                         |
| stripe         | promotion_codes                         | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'promotion_codes', ...)`                             |
| stripe         | refunds                                 | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'refunds', ...)`                                     |
| stripe         | setup_intents                           | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'setup_intents', ...)`                               |
| stripe         | subscriptions                           | created · $gte; customer · $eq; status · $eq                                                                                                                                                                                                                                                                              | —                         | `queryResources.stripe.subscriptions`                                                    |
| stripe         | tax_rates                               | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'tax_rates', ...)`                                   |
| stripe         | transfers                               | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'transfers', ...)`                                   |
| stripe         | webhook_endpoints                       | created · $gte                                                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('stripe', 'webhook_endpoints', ...)`                           |
| twilio         | list_account                            | friendly_name · $eq; status · $eq · active/suspended/closed                                                                                                                                                                                                                                                               | —                         | `queryIntegrationResource('twilio', 'list_account', ...)`                                |
| twilio         | list_applications                       | friendly_name · $eq                                                                                                                                                                                                                                                                                                       | —                         | `queryIntegrationResource('twilio', 'list_applications', ...)`                           |
| twilio         | list_call                               | start_time · $gte; status · $eq · queued/ringing/in-progress/completed/busy/failed/no-answer/canceled                                                                                                                                                                                                                     | —                         | `queryIntegrationResource('twilio', 'list_call', ...)`                                   |
| twilio         | list_conferences                        | friendly_name · $eq; status · $eq · init/in-progress/completed                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('twilio', 'list_conferences', ...)`                            |
| twilio         | list_incoming_phone_numbers             | friendly_name · $eq; phone_number · $eq                                                                                                                                                                                                                                                                                   | —                         | `queryIntegrationResource('twilio', 'list_incoming_phone_numbers', ...)`                 |
| twilio         | list_message                            | date_sent · $gte                                                                                                                                                                                                                                                                                                          | —                         | `queryIntegrationResource('twilio', 'list_message', ...)`                                |
| twilio         | list_usage_records                      | category · $eq; start_date · $gte; end_date · $lte                                                                                                                                                                                                                                                                        | —                         | `queryResources.twilio.listUsageRecords`                                                 |
| vantage        | anomaly_alerts                          | cost_report_token · $eq; created_at · $gte/$lte; provider · $eq; service · $eq                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('vantage', 'anomaly_alerts', ...)`                             |
| vantage        | audit_logs                              | created_at · $gte/$lte                                                                                                                                                                                                                                                                                                    | —                         | `queryIntegrationResource('vantage', 'audit_logs', ...)`                                 |
| vantage        | cost_provider_accounts                  | workspace_token · $eq                                                                                                                                                                                                                                                                                                     | —                         | `queryIntegrationResource('vantage', 'cost_provider_accounts', ...)`                     |
| vantage        | cost_providers                          | workspace_token · $eq                                                                                                                                                                                                                                                                                                     | —                         | `queryIntegrationResource('vantage', 'cost_providers', ...)`                             |
| vantage        | cost_reports                            | folder_token · $eq                                                                                                                                                                                                                                                                                                        | —                         | `queryIntegrationResource('vantage', 'cost_reports', ...)`                               |
| vantage        | cost_services                           | workspace_token · $eq                                                                                                                                                                                                                                                                                                     | —                         | `queryIntegrationResource('vantage', 'cost_services', ...)`                              |
| vantage        | costs                                   | accrued_at · $gte/$lte; cost_report_token · $eq                                                                                                                                                                                                                                                                           | —                         | `queryIntegrationResource('vantage', 'costs', ...)`                                      |
| vantage        | folders                                 | type · $eq · CostFolder/ProviderResourceFolder                                                                                                                                                                                                                                                                            | —                         | `queryIntegrationResource('vantage', 'folders', ...)`                                    |
| vantage        | integrations                            | account_identifier · $eq; provider · $eq · aws/azure/gcp/snowflake/databricks/mongo/datadog/fastly/new_relic/opencost/open_ai/oracle/confluent/planetscale/coralogix/kubernetes/custom_provider/github/linode/grafana/clickhouse/temporal/twilio/azure_csp/anthropic/anyscale/cursor/elastic/vercel/redis_cloud/circle_ci | —                         | `queryIntegrationResource('vantage', 'integrations', ...)`                               |
| vantage        | recommendations                         | status · $eq · active/archived; category · $eq; created_at · $gte/$lte; provider · $eq · aws/gcp/azure/kubernetes/datadog; type · $eq; workspace_token · $eq                                                                                                                                                              | —                         | `queryIntegrationResource('vantage', 'recommendations', ...)`                            |
| zoom           | users                                   | status · $eq                                                                                                                                                                                                                                                                                                              | —                         | `queryIntegrationResource('zoom', 'users', ...)`                                         |

<!-- query-capability-table:end -->

MongoDB is a trademark of MongoDB, Inc. This project isn't affiliated with or endorsed
by MongoDB, Inc.

## Update an integration

To update an integration from a newer OpenAPI document, follow these steps:

1. Generate the specs into a staging folder:

   ```bash
   dogsled extract generate SPEC_URL --integration NAME --directory STAGING_DIR
   ```

   The placeholders are the same as in [Add an integration](#add-an-integration).

1. Compare the generated files with the files in `sources/NAME/`.
1. Merge the changes in the library format, and keep the manual customizations.
1. Rebuild the package, and then run the checks from
   [Add an integration](#add-an-integration).

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/integrations build
pnpm --filter @bobsled-inc/integrations typecheck
pnpm --filter @bobsled-inc/integrations test:unit
```

## Related documentation

- [Use library integrations](../../docs/guides/use-library-integrations.md): run,
  customize, or generate integrations.
- [Connectors](../../docs/reference/connectors.md): every integration, source type,
  and destination.
- [Extract from an API](../../docs/guides/extract-from-an-api.md): write an
  integration by hand.
