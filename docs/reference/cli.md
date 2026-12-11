# CLI reference

This page lists every `dogsled` command and flag, as printed by `--help`. To see the
same text in a terminal, run `dogsled COMMAND --help`.

This page is generated. After you change a command, build the packages and run
`node scripts/docs/cli-reference.mjs > docs/reference/cli.md`.

## Commands

The following commands are available:

- [`dogsled ontology`](#dogsled-ontology): Author, validate, and exchange customer ontologies
- [`dogsled init`](#dogsled-init): Initialize a new Dogsled project
- [`dogsled doctor`](#dogsled-doctor): Check Dogsled project health
- [`dogsled extract`](#dogsled-extract): Extractor commands
- [`dogsled pipeline`](#dogsled-pipeline): Pipe extractor output directly into the loader
- [`dogsled load`](#dogsled-load): Loader commands
- [`dogsled model`](#dogsled-model): Modeling commands
- [`dogsled query`](#dogsled-query): Run a SQL query against a DuckDB or BigQuery database
- [`dogsled source-query`](#dogsled-source-query): Run a SQL query over sources.* with lazy API resource materialization
- [`dogsled vq`](#dogsled-vq): Run parameterized verified queries
- [`dogsled sync`](#dogsled-sync): Run outbound sync actions from warehouse projections
- [`dogsled entity-graph`](#dogsled-entity-graph): Entity graph commands
- [`dogsled activate`](#dogsled-activate): Dispatch entity projection records to external systems via action specs
- [`dogsled sdk`](#dogsled-sdk): Generate a typed SDK for the project entity graph
- [`dogsled integrations`](#dogsled-integrations): Browse and scaffold from the integration library
- [`dogsled mcp`](#dogsled-mcp): MCP extractor commands
- [`dogsled act`](#dogsled-act): Execute an action from the Dogsled action registry
- [`dogsled ai`](#dogsled-ai): Test Dogsled model-role connections
- [`dogsled embed`](#dogsled-embed): Embedding commands
- [`dogsled setup`](#dogsled-setup): Recommend, write and check a project setup from a plain-English goal
- [`dogsled skill`](#dogsled-skill): Inspect and configure Project Skills
- [`dogsled runner`](#dogsled-runner): Validate and run Dogsled pipelines
- [`dogsled examples`](#dogsled-examples): List or scaffold bundled example projects
- [`dogsled learn`](#dogsled-learn): Interactive CLI tutorial — learn Dogsled step by step
- [`dogsled onboarding`](#dogsled-onboarding): Inspect tutorial progress and render its local data explorer

## `dogsled`

```text
Usage: dogsled [options] [command]

Extract, load and model data with YAML project files

Options:
  -V, --version                    Display the CLI version
  --json                           Emit all output as newline-delimited JSON
                                   (default: false)
  --verbose                        Enable verbose / debug-level output (default:
                                   false)
  --quiet                          Suppress all non-error output (default:
                                   false)
  --config <path>                  Path to a Dogsled project config file
  --project-root <path>            Dogsled Project root (default: current
                                   directory)
  --no-color                       Disable ANSI colour codes
  -h, --help                       display help for command

Commands:
  ontology                         Author, validate, and exchange customer
                                   ontologies
  init [options] [project-name]    Initialize a new Dogsled project
  doctor [options]                 Check Dogsled project health
  extract [options]                Extractor commands
  pipeline [options]               Pipe extractor output directly into the
                                   loader
  load                             Loader commands
  model [options]                  Modeling commands
  query [options] <sql>            Run a SQL query against a DuckDB or BigQuery
                                   database
  source-query [options] <sql...>  Run a SQL query over sources.* with lazy API
                                   resource materialization
  vq [options] <name>              Run parameterized verified queries
  sync                             Run outbound sync actions from warehouse
                                   projections
  entity-graph [options]           Entity graph commands
  activate [options] [sync_name]   Dispatch entity projection records to
                                   external systems via action specs
  sdk                              Generate a typed SDK for the project entity
                                   graph
  integrations                     Browse and scaffold from the integration
                                   library
  mcp [options]                    MCP extractor commands
  act [options] [action]           Execute an action from the Dogsled action
                                   registry
  ai                               Test Dogsled model-role connections
  embed                            Embedding commands
  setup                            Recommend, write and check a project setup
                                   from a plain-English goal
  skill [options]                  Inspect and configure Project Skills
  runner                           Validate and run Dogsled pipelines
  examples                         List or scaffold bundled example projects
  learn [options]                  Interactive CLI tutorial — learn Dogsled step
                                   by step
  onboarding                       Inspect tutorial progress and render its
                                   local data explorer
  help [command]                   display help for command
```

### `dogsled ontology`

```text
Usage: dogsled ontology [options] [command]

Author, validate, and exchange customer ontologies

Options:
  -h, --help                       display help for command

Commands:
  list [options]                   List ontology and mapping files
  describe [options] [name]        Read exact ontology definitions
  validate [options]               Validate definitions without querying data
  create [options] <path> <input>  Preview creation from a native YAML file
  edit [options] <path> <patch>    Preview a patch from a YAML or JSON file
  delete [options] <path>          Preview deletion and affected references
  import [options] <inputs...>     Preview native files from Ossie documents
  export [options]                 Preview Ossie ontology documents
  serve [options]                  Serve config-only ontology MCP tools over
                                   local stdio
  help [command]                   display help for command
```

#### `dogsled ontology list`

```text
Usage: dogsled ontology list [options]

List ontology and mapping files

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  -h, --help             display help for command
```

#### `dogsled ontology describe`

```text
Usage: dogsled ontology describe [options] [name]

Read exact ontology definitions

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --concept <name>       Exact concept name
  --limit <count>        Maximum concepts (default: "50")
  -h, --help             display help for command
```

#### `dogsled ontology validate`

```text
Usage: dogsled ontology validate [options]

Validate definitions without querying data

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --strict               Fail on unverified checks
  -h, --help             display help for command
```

#### `dogsled ontology create`

```text
Usage: dogsled ontology create [options] <path> <input>

Preview creation from a native YAML file

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --apply                Write the new file
  -h, --help             display help for command
```

#### `dogsled ontology edit`

```text
Usage: dogsled ontology edit [options] <path> <patch>

Preview a patch from a YAML or JSON file

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --apply                Apply the patch
  -h, --help             display help for command
```

#### `dogsled ontology delete`

```text
Usage: dogsled ontology delete [options] <path>

Preview deletion and affected references

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --apply                Delete the file
  -h, --help             display help for command
```

#### `dogsled ontology import`

```text
Usage: dogsled ontology import [options] <inputs...>

Preview native files from Ossie documents

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --connection <name>    Explicit connection for imported sources
  -h, --help             display help for command
```

#### `dogsled ontology export`

```text
Usage: dogsled ontology export [options]

Preview Ossie ontology documents

Options:
  --project-root <path>      Project root
  --json                     JSON output
  --yaml                     YAML output
  --ossie-version <version>  Required ontology target: 0.2.0.dev0 (default:
                             "0.1.1")
  --strict                   Reject lossy conversion
  --vendor <name>            vendor_name for Dogsled extensions (default:
                             DOGSLED); import reads only DOGSLED
  --out <directory>          Write into a new directory
  -h, --help                 display help for command
```

#### `dogsled ontology serve`

```text
Usage: dogsled ontology serve [options]

Serve config-only ontology MCP tools over local stdio

Options:
  --project-root <path>  Project root
  --json                 JSON output
  --yaml                 YAML output
  --allow-write          Permit file changes through MCP; previews are always
                         available
  -h, --help             display help for command
```

### `dogsled init`

```text
Usage: dogsled init [options] [project-name]

Initialize a new Dogsled project

Arguments:
  project-name          Project directory name (created relative to the current
                        directory)

Options:
  --ducklake            Use DuckLake (default backend)
  --duckdb              Use DuckDB-classic instead of DuckLake
  --destination <kind>  Destination backend
                        (ducklake|duckdb|postgres|snowflake|bigquery)
  --local               Deprecated no-op — initialization is always local
  -h, --help            display help for command
```

### `dogsled doctor`

```text
Usage: dogsled doctor [options]

Check Dogsled project health

Options:
  --config <path>        Path to dogsled.yml
  --project-root <path>  Dogsled Project root (default: current directory)
  --no-guide             Skip Project guide validation
  --json                 Emit JSON
  --yaml                 Emit YAML
  -h, --help             display help for command
```

### `dogsled extract`

```text
Usage: dogsled extract [options] [command]

Extractor commands

Options:
  -v, --verbose            Verbose output
  -q, --quiet              Suppress non-error output
  --log-format <format>    Control log format: json or pretty
  -h, --help               display help for command

Commands:
  run [args...]            Run extraction pipeline
  estimate [args...]       Estimate extraction work
  health-check [args...]   Run a lightweight integration health check
  discover [args...]       List resources for an integration
  validate [args...]       Validate integration and resource specs
  init [args...]           Scaffold a new extractor project
  lookup [args...]         Look up records using a resource lookup operation
  topup [args...]          Extract records within a cursor range
  generate [args...]       Generate extractor specs from an OpenAPI document
  check [args...]          Compare integration specs with an OpenAPI document
  commit-state [args...]   Commit captured extraction state
  activate [args...]       Dispatch records through API actions
  mcp [args...]            Inspect and use MCP integrations
  verify [args...]         Verify integration specs offline
  scaffold-test [args...]  Test auth, config, and one record per resource
  smoke-test [args...]     Alias for scaffold-test
  test-auth [args...]      Alias for scaffold-test
  help [command]           display help for command
```

#### `dogsled extract run`

```text
Usage: dogsled extract run [options] [resources...]

Run extraction pipeline

Arguments:
  resources                                        Resource names to extract (default: all)

Options:
  --integration <name>                             Integration to extract from
  --full-refresh                                   Ignore bookmarks and extract from the beginning
  --input <key=value...>                           Input override values (default: [])
  --default-via <id>                               Override source integration's default_transport for this run
  --resource-via <name:id...>                      Force a specific transport for one resource (repeatable). Wins over --default-via. (default: {})
  --resource-inputs-json <json>                    JSON object of per-resource input overrides: {"<resource>":{"<input>":"value"}}. Merged over --input for that resource only; array values are JSON-encoded.
  --resource-input-matrices-json <json>            JSON object of static per-resource input matrices. Each tuple is extracted into the same stream.
  --resource-input-matrix-concurrency-json <json>  JSON object of per-resource matrix concurrency values between 1 and 64.
  --output <mode>                                  Output mode: stdout or file
  --limit <count>                                  Cap number of records (for testing)
  --lint                                           Validate responses and detect schema drift
  --batch                                          Enable batch output
  --batch-format <format>                          Batch file format: jsonl or parquet
  --batch-size <count>                             Records per batch file
  --emit-model-spec-source                         Generate Model Spec source YAML alongside extraction
  --embed-config-file <path>                       Path to a JSON file with the resolved pipeline embed config (used to pre-fill embedding columns in --emit-model-spec-source scaffolds)
  --advance-state                                  Persist state after a successful run
  --no-state-write                                 Do not persist state during extraction
  --plan <name>                                    Execute only the steps in a named extract-intents plan
  --output-dir <path>                              Directory for run_summary.json output
  --timeout <ms>                                   Overall extraction timeout in milliseconds (default: "14400000")
  --max-consecutive-failures <n>                   Circuit breaker threshold (default: "5")
  --state-backend <url>                            State backend URL (file://<path> or https://...). Default: local file at config state_dir.
  --state-auth-env <var>                           Name of env var holding the Bearer token for the HTTP state backend.
  --warehouse <selector>                           Pipeline-scoped Snowflake warehouse selector
  --query-tag <tag>                                Snowflake query tag for this execution
  -h, --help                                       display help for command
```

#### `dogsled extract estimate`

```text
Usage: dogsled extract estimate [options]

Estimate billable extract spend for a named plan

Options:
  --plan <name>      Plan name from extract-intents.yml
  --format <format>  Output format: text or json (default: "text")
  -h, --help         display help for command
```

#### `dogsled extract health-check`

```text
Usage: dogsled extract health-check [options] <integration>

Validate connectivity and response parsing for an integration

Arguments:
  integration             Integration name

Options:
  --resource <name>       Specific resource to check (default: scoped pipeline
                          resource or first health-check candidate)
  --input <key=value...>  Input override values (default: [])
  -h, --help              display help for command
```

#### `dogsled extract discover`

```text
Usage: dogsled extract discover [options] <integration>

List resources for an integration

Arguments:
  integration        Integration name

Options:
  --no-check-api     Skip API connectivity check
  --probe            Infer output fields from a sample API response
  --format <format>  Output format: text or json (default: "text")
  -h, --help         display help for command
```

#### `dogsled extract validate`

```text
Usage: dogsled extract validate [options] [target]

Validate integration and resource specs

Arguments:
  target                   Integration name or integration/resource to validate

Options:
  --check-env              Verify that referenced env vars are set
  --strict                 Treat warnings as validation failures
  --format <format>        Output format: text or json (default: "text")
  --semantic-check [mode]  Warn on missing semantic metadata; use
                           --semantic-check=strict to exit 2
  -h, --help               display help for command
```

#### `dogsled extract init`

```text
Usage: dogsled extract init [options] [directory]

Scaffold a new extractor project

Arguments:
  directory             Directory to create (default: ".")

Options:
  --integration <name>  Name for the example integration (default:
                        "example_api")
  -h, --help            display help for command
```

#### `dogsled extract lookup`

```text
Usage: dogsled extract lookup [options]

Look up records using a resource lookup operation

Options:
  --integration <name>    Integration to use
  --resource <name>       Resource to look up
  --input <key=value...>  Lookup input values (default: [])
  --output <mode>         Output mode: stdout or file
  -h, --help              display help for command
```

#### `dogsled extract topup`

```text
Usage: dogsled extract topup [options]

Extract records within a cursor range (incremental top-up)

Options:
  --integration <name>    Integration to use
  --resource <name>       Resource to extract
  --since <value>         Start cursor: ISO timestamp or relative duration (e.g.
                          2h, 1d)
  --until <value>         End cursor: ISO timestamp or relative duration
  --advance-state         Persist state after extraction (default: false)
  --input <key=value...>  Input override values (default: [])
  --output <mode>         Output mode: stdout or file
  --limit <count>         Cap number of records
  -h, --help              display help for command
```

#### `dogsled extract generate`

```text
Usage: dogsled extract generate [options] <source>

Generate extractor specs from an OpenAPI document

Arguments:
  source                Path to OpenAPI spec (JSON/YAML) or HTTPS URL

Options:
  --integration <name>  Integration name override (default: inferred from spec)
  --directory <dir>     Output directory (default: ".")
  --tags <tags>         Only endpoints with these tags (comma-separated)
  --force               Overwrite existing files
  --dry-run             Print YAML to stdout, don't write files
  -h, --help            display help for command
```

#### `dogsled extract check`

```text
Usage: dogsled extract check [options] <integration> [resource]

Check integration specs against an OpenAPI document for drift

Arguments:
  integration         Integration name
  resource            Optional resource name to check (default: all)

Options:
  --openapi <url>     Path or URL to OpenAPI spec (JSON/YAML)
  --format <format>   Output format: text or json (default: "text")
  --severity <level>  Minimum severity to report: error, warn, or info (default:
                      "info")
  -h, --help          display help for command
```

#### `dogsled extract commit-state`

```text
Usage: dogsled extract commit-state [options]

Commit captured extractor STATE messages to durable state

Options:
  --integration <name>   Integration to commit state for
  --capture-file <path>  Captured extractor stdout JSONL file
  --json                 Output machine-readable JSON
  -v, --verbose          Verbose output
  -q, --quiet            Suppress non-error output
  --log-format <format>  Log format: json or pretty
  --state-backend <url>  State backend override used by the captured extraction
  -h, --help             display help for command
```

#### `dogsled extract activate`

```text
Usage: dogsled extract activate [options]

Dispatch API activation actions for RECORD JSONL read from stdin

Options:
  --action <path>         Path to an API action YAML spec
  --integration <path>    Path to the integration/source YAML spec
  --projection-ref <ref>  Projection ref for idempotency keys (default: "stdin")
  --sync-name <name>      Sync name for emitted activation results (default:
                          "activate")
  --dry-run               Emit skipped activation results without dispatching
                          HTTP requests (default: false)
  --limit <n>             Maximum records to process
  -h, --help              display help for command
```

#### `dogsled extract mcp`

```text
Usage: dogsled extract mcp [options] [command]

Author and inspect MCP extractor resources

Options:
  -h, --help                                display help for command

Commands:
  list-builders [options]                   List contained MCP query filter builders
  list-tools [options] <integration>        List tools exposed by an MCP integration
  discover [options] <integration>          Discover MCP tools and optionally write resource scaffolds
  verify-redaction [options] <integration>  Dry-run a tool and print the redacted result or error
  help [command]                            display help for command
```

#### `dogsled extract mcp list-builders`

```text
Usage: dogsled extract mcp list-builders [options]

List contained MCP query filter builders

Options:
  --format <format>  Output format: text or json (default: "text")
  -h, --help         display help for command
```

#### `dogsled extract mcp list-tools`

```text
Usage: dogsled extract mcp list-tools [options] <integration>

List tools exposed by an MCP integration

Arguments:
  integration          Integration name

Options:
  --transport-id <id>  MCP transport id to use for multi-transport sources
  --format <format>    Output format: text or json (default: "text")
  -h, --help           display help for command
```

#### `dogsled extract mcp discover`

```text
Usage: dogsled extract mcp discover [options] <integration>

Discover MCP tools and optionally write resource scaffolds

Arguments:
  integration          Integration name

Options:
  --transport-id <id>  MCP transport id to use for multi-transport sources
  --write              Write safe resource scaffold files
  --overwrite          Overwrite existing scaffold files
  --no-dry-run         Do not call tools without outputSchema for shape
                       inference
  --concurrency <n>    Maximum concurrent dry-run probes (capped at 8) (default:
                       "4")
  --format <format>    Output format: text or json (default: "text")
  -h, --help           display help for command
```

#### `dogsled extract mcp verify-redaction`

```text
Usage: dogsled extract mcp verify-redaction [options] <integration>

Dry-run a tool and print the redacted result or error

Arguments:
  integration          Integration name

Options:
  --transport-id <id>  MCP transport id to use for multi-transport sources
  --tool <name>        Tool name to dry-run
  --format <format>    Output format: text or json (default: "text")
  -h, --help           display help for command
```

#### `dogsled extract verify`

```text
Usage: dogsled extract verify [options] [target]

Verify integration specs offline, including quality checks and OpenAPI drift
when available

Arguments:
  target              Integration name or integration/resource to verify

Options:
  --check-env         Warn when referenced env vars are not set
  --mock              Run fixture-backed mock extraction checks for HTTP
                      resources
  --openapi <url>     Override OpenAPI spec URL/path for a single integration
  --format <format>   Output format: text or json (default: "text")
  --severity <level>  Minimum severity to report: error, warn, or info (default:
                      "warn")
  -h, --help          display help for command
```

#### `dogsled extract scaffold-test`

```text
Usage: dogsled extract scaffold-test [options] <integration>

Test auth, config, and one record per resource

Arguments:
  integration            Integration name

Options:
  --resource <name>      Test a single resource instead of all
  --allow-billable-test  Allow scaffold-testing billable resources
  -h, --help             display help for command
```

#### `dogsled extract smoke-test`

```text
Usage: dogsled extract smoke-test [options] <integration>

Options:
  --resource <name>
  --allow-billable-test
  -h, --help             display help for command
```

#### `dogsled extract test-auth`

```text
Usage: dogsled extract test-auth [options] <integration>

Options:
  --resource <name>
  --allow-billable-test
  -h, --help             display help for command
```

### `dogsled pipeline`

```text
Usage: dogsled pipeline [options]

Pipe extractor output directly into the loader

Options:
  --integration <name>                       Integration to extract from
  --resource <name...>                       Resource names to extract (default: all)
  --format <format>                          Output format: jsonl, csv, parquet, or arrow
  --output-dir <dir>                         Local output directory (default: "./output")
  --dest <dest>                              Destination: local, gcs, s3, duckdb, bigquery, snowflake, databricks, postgres, mysql, clickhouse, or turbopuffer
  --gcs-bucket <bucket>                      GCS bucket name
  --gcs-prefix <prefix>                      GCS object prefix
  --s3-bucket <bucket>                       S3 bucket name
  --s3-prefix <prefix>                       S3 object prefix
  --db-path <path>                           DuckDB database file path
  --target-schema <schema>                   Database target schema
  --project-id <id>                          BigQuery project ID
  --dataset-id <id>                          BigQuery dataset ID
  --location <location>                      BigQuery location
  --key-filename <path>                      BigQuery service account key file
  --bq-access-token <token>                  BigQuery pre-minted OAuth token (overrides key-filename)
  --sf-account <account>                     Snowflake account identifier
  --sf-username <user>                       Snowflake username
  --sf-password <pass>                       Snowflake password
  --sf-private-key-path <path>               Path to Snowflake private key file
  --sf-private-key-passphrase <pass>         Passphrase for Snowflake private key
  --sf-access-token <token>                  Snowflake pre-minted OIDC JWT
  --sf-workload-identity-token <env>         Snowflake workload identity token environment variable reference
  --sf-token-command <command>               Snowflake command printing JSON {"access_token","expires_at"}; takes precedence over --sf-access-token
  --sf-warehouse <wh>                        Snowflake warehouse
  --sf-database <db>                         Snowflake database
  --sf-role <role>                           Snowflake role
  --databricks-host <host>                   Databricks server hostname
  --databricks-http-path <path>              Databricks SQL warehouse HTTP path
  --databricks-catalog <catalog>             Databricks catalog
  --databricks-schema <schema>               Databricks schema
  --databricks-token <token>                 Databricks access token
  --databricks-oauth-client-id <id>          Databricks OAuth client ID
  --databricks-oauth-client-secret <secret>  Databricks OAuth client secret
  --postgres-host <host>                     Postgres host
  --postgres-port <port>                     Postgres port
  --postgres-database <db>                   Postgres database
  --postgres-schema <schema>                 Postgres schema
  --postgres-user <user>                     Postgres username
  --postgres-password <pass>                 Postgres password
  --postgres-ssl                             Postgres SSL
  --mysql-host <host>                        MySQL host
  --mysql-port <port>                        MySQL port
  --mysql-database <database>                MySQL database name
  --mysql-user <user>                        MySQL user
  --mysql-password <password>                MySQL password
  --mysql-ssl                                Use SSL for MySQL connection
  --clickhouse-host <host>                   ClickHouse host
  --clickhouse-port <port>                   ClickHouse HTTP port
  --clickhouse-database <db>                 ClickHouse database
  --clickhouse-username <user>               ClickHouse username
  --clickhouse-password <pass>               ClickHouse password
  --clickhouse-ssl                           Use HTTPS for the ClickHouse connection
  --clickhouse-vector-index                  Create vector_similarity indexes for vector columns
  --turbopuffer-api-key <key>                Turbopuffer API key
  --turbopuffer-region <region>              Turbopuffer region
  --turbopuffer-namespace-prefix <prefix>    Turbopuffer namespace prefix
  --turbopuffer-distance-metric <metric>     cosine_distance or euclidean_squared
  --turbopuffer-full-text-columns <cols>     Comma-separated columns to index for BM25
  --load-strategy <strategy>                 Database load strategy: append, merge, or full_refresh
  --table-prefix <prefix>                    Prefix prepended to all table names (e.g. "vantage__")
  --full-refresh                             Ignore bookmarks and extract from the beginning
  --start-date <date>                        Backfill start date passed to the extractor as input.start_date
  --end-date <date>                          Backfill end date passed to the extractor as input.end_date
  --batch                                    Enable batch output
  --batch-format <format>                    Batch file format: jsonl or parquet
  --batch-size <count>                       Records per batch file
  --buffer-size <count>                      Number of records to buffer before flushing in streaming mode
  --emit-model-spec-source                   Generate Model Spec source YAML alongside extraction
  --input <key=value>                        Input override values (default: [])
  -v, --verbose                              Verbose output
  -q, --quiet                                Suppress non-error output
  --log-file <path>                          Write all stderr logs to a file (in addition to terminal)
  --log-format <format>                      Control log format: json or pretty
  --embed-config-json <json>                 Serialized embedder configuration payload
  -h, --help                                 display help for command
```

### `dogsled load`

```text
Usage: dogsled load [options] [command]

Loader commands

Options:
  -h, --help               display help for command

Commands:
  run [args...]            Read protocol messages from stdin and load them into
                           a destination
  publish [args...]        Make a staged load visible: upload its files, or move
                           its staged rows one table per transaction
  discard [args...]        Drop what a staged load left: its staging tables and
                           staged files
  assert [args...]         Run SQL assertions against a DuckDB or BigQuery
                           destination
  check [args...]          Validate destination connectivity and permissions
  query [args...]          Run a SQL query against a DuckDB or BigQuery database
                           and print results
  vector-labels [args...]  Internal step of a pipeline run with vector column
                           instructions: read the labels of its vector columns
                           and print which take vectors (snowflake, bigquery,
                           postgres, clickhouse, databricks)
  help [command]           display help for command
```

#### `dogsled load run`

```text
Usage: dogsled load run [options]

Read protocol messages from stdin and load them into a destination

Options:
  --format <format>                                   Output format: jsonl, csv, parquet, or arrow
  --dest <dest>                                       Destination: local, gcs, s3, duckdb, ducklake, sqlite, bigquery, snowflake, postgres, mysql, mssql, databricks, clickhouse, turbopuffer, elasticsearch, chroma, or pgvector (default: "local")
  --output-dir <dir>                                  Local output directory (default: "./output")
  --gcs-bucket <bucket>                               GCS bucket name
  --gcs-prefix <prefix>                               GCS object prefix
  --s3-bucket <bucket>                                S3 bucket name
  --s3-prefix <prefix>                                S3 object prefix
  --s3-region <region>                                AWS region
  --s3-role-arn <arn>                                 AWS IAM role ARN for assume-role credentials
  --s3-external-id <id>                               AWS external ID for assume-role credentials
  --stream-subfolder <path>                           Folder added inside each stream folder for local, gcs and s3 destinations (for example data/run-1)
  --object-metadata <json>                            JSON object of text values stored as metadata on each file a copy writes to gcs and s3 destinations (for example '{"team":"data"}'); no $NAME in a value is expanded
  --db-path <path>                                    DuckDB database file path
  --ducklake-catalog-url <url>                        DuckLake catalog URL
  --ducklake-data-path <path>                         DuckLake data path
  --ducklake-alias <alias>                            DuckLake attach alias (default: "lake")
  --target-schema <schema>                            Schema for DuckDB, DuckLake, SQLite, Snowflake (default: "main")
  --project-id <id>                                   BigQuery project ID
  --dataset-id <id>                                   BigQuery dataset ID
  --location <location>                               BigQuery location
  --key-filename <path>                               BigQuery service account key file
  --bq-access-token <token>                           BigQuery pre-minted OAuth access token (mirrors dbt-bigquery oauth-secrets); takes precedence over --key-filename
  --bq-token-command <command>                        Shell command printing JSON {"access_token","expires_at"} for a refreshable BigQuery/GCS token; refreshes mid-run. Takes precedence over --bq-access-token
  --load-strategy <strategy>                          Database load strategy: append, merge, or full_refresh (overrides per-stream)
  --stream-load-strategy <stream:strategy...>         Load strategy for one stream (repeatable). Wins over --load-strategy and the SCHEMA message. (default: {})
  --stream-schema-behavior <stream:mode...>           Schema contract behavior for one stream (repeatable). Wins over --schema-behavior and the SCHEMA message. (default: {})
  --stream-table <stream:table...>                    Destination table name for one stream (repeatable). Replaces --table-prefix + stream entirely. (default: {})
  --stream-table-ownership-marker <stream:marker...>  Ownership marker for one reserved Snowflake table (repeatable). (default: {})
  --schema-behavior <mode>                            Schema contract behavior: evolve, strict, or freeze (overrides per-stream)
  --reconcile-schema <stream...>                      One-shot Snowflake schema reconciliation for a stream (repeatable; requires full_refresh) (default: [])
  --log-format <format>                               Log output format: text or json (default: "text")
  --memory-limit <size>                               DuckDB memory limit (e.g., 2GB, 512MB)
  --buffer-size <count>                               Number of records to buffer before flushing in streaming mode (default: 10000)
  --target-file-size <mb>                             Target file size in MB for BigQuery load jobs
  --staging-format <format>                           BigQuery staging format: parquet or jsonl
  --gcs-staging-bucket <bucket>                       GCS bucket for BigQuery staging files
  --gcs-staging-prefix <prefix>                       GCS object prefix for BigQuery staging files
  --max-concurrent-loads <count>                      Max concurrent load jobs
  --checkpoint-dir <path>                             Directory for saving checkpoint state
  --max-buffer-memory <size>                          Max memory for record buffers (e.g., 512MB, 2GB)
  --metrics-file <path>                               Write JSON metrics summary to this file
  --max-load-jobs <count>                             Max BigQuery load jobs before backpressure (default 9000)
  --table-prefix <prefix>                             Prefix prepended to all table names (e.g. "vantage__")
  --sf-account <account>                              Snowflake account identifier
  --sf-username <user>                                Snowflake username
  --sf-password <pass>                                Snowflake password
  --sf-access-token <token>                           Snowflake pre-minted OIDC token; forces OAUTH
  --sf-token-command <command>                        Command returning Snowflake OIDC token JSON
  --sf-workload-identity-token <env>                  Snowflake workload identity token environment variable reference
  --sf-private-key-path <path>                        Path to Snowflake private key file
  --sf-private-key-passphrase <pass>                  Passphrase for Snowflake private key
  --sf-warehouse <wh>                                 Snowflake warehouse
  --sf-database <db>                                  Snowflake database
  --sf-role <role>                                    Snowflake role
  --query-tag <tag>                                   Trusted Snowflake query tag for this run
  --postgres-host <host>                              Postgres host
  --postgres-port <port>                              Postgres port
  --postgres-database <db>                            Postgres database
  --postgres-schema <schema>                          Postgres schema (default: "public")
  --postgres-user <user>                              Postgres username
  --postgres-password <pass>                          Postgres password
  --postgres-ssl                                      Postgres SSL (default: false)
  --mysql-host <host>                                 MySQL host
  --mysql-port <port>                                 MySQL port
  --mysql-database <database>                         MySQL database name
  --mysql-user <user>                                 MySQL user
  --mysql-password <password>                         MySQL password
  --mysql-ssl                                         Use SSL for MySQL connection
  --databricks-host <host>                            Databricks server hostname
  --databricks-http-path <path>                       Databricks HTTP path
  --databricks-token <token>                          Databricks access token
  --databricks-oauth-client-id <id>                   Databricks OAuth M2M client ID
  --databricks-oauth-client-secret <secret>           Databricks OAuth M2M client secret
  --databricks-catalog <catalog>                      Databricks catalog
  --databricks-schema <schema>                        Databricks schema
  --clickhouse-host <host>                            ClickHouse host
  --clickhouse-port <port>                            ClickHouse port
  --clickhouse-database <db>                          ClickHouse database
  --clickhouse-username <user>                        ClickHouse username
  --clickhouse-password <pass>                        ClickHouse password
  --clickhouse-ssl                                    Use HTTPS for the ClickHouse connection (default: false)
  --clickhouse-vector-index                           Create a vector_similarity index for vector columns (ClickHouse 25.8+) (default: false)
  --elasticsearch-host <host>                         Elasticsearch host
  --elasticsearch-port <port>                         Elasticsearch port
  --elasticsearch-index <index>                       Elasticsearch index name
  --elasticsearch-api-key <key>                       Elasticsearch API key
  --elasticsearch-username <username>                 Elasticsearch username
  --elasticsearch-password <password>                 Elasticsearch password
  --elasticsearch-ssl                                 Use HTTPS for Elasticsearch connection (default: false)
  --elasticsearch-vector-dimension <dims>             Elasticsearch vector dimension
  --chroma-host <host>                                Chroma server hostname
  --chroma-port <port>                                Chroma port
  --chroma-tenant <tenant>                            Chroma tenant
  --chroma-database <database>                        Chroma database
  --pgvector-host <host>                              PgVector host
  --pgvector-port <port>                              PgVector port
  --pgvector-database <db>                            PgVector database
  --pgvector-schema <schema>                          PgVector schema (default: "public")
  --pgvector-user <user>                              PgVector username
  --pgvector-password <pass>                          PgVector password
  --pgvector-ssl                                      PgVector SSL (default: false)
  --vector-dimension <dim>                            Vector embedding dimension
  --vector-columns <cols>                             Comma-separated list of vector columns
  --turbopuffer-api-key <key>                         Turbopuffer API key (use $ENV_VAR)
  --turbopuffer-region <region>                       Turbopuffer region (default gcp-us-central1)
  --turbopuffer-namespace-prefix <prefix>             Prefix prepended to namespace names
  --turbopuffer-distance-metric <metric>              cosine_distance or euclidean_squared
  --turbopuffer-full-text-columns <cols>              Comma-separated string columns to index for BM25
  --load-file <path>                                  Path to a target YAML file: an integration reference with optional overrides and defaults.
  --load-integration <name>                           Destination integration name. Resolves integrations/<name>.yml. Lighter alternative to --load-file when only the integration is needed.
  --staged-dir <dir>                                  Write only to staging, in this private folder; `load publish` makes it visible later (local, gcs, s3, postgres)
  --staged-attempt <id>                               Attempt ID recorded in the staging manifest (default: random)
  --staged-deadline <time>                            ISO 8601 time used to estimate whether publish fits before the deadline
  --staged-disk-reserve <size>                        Free disk that staged files, warehouse buffers and a pipeline capture must leave, for example 8GB (8e9 bytes). Default 8GiB. 0 turns the buffer and capture checks off
  --dry-run                                           Read protocol and print strategy table without loading
  --vector-plan <path>                                Internal step of a pipeline run with vector column instructions: the plan from `load vector-labels` to check and label vector columns against (snowflake, bigquery, postgres, clickhouse, databricks)
  -h, --help                                          display help for command
```

#### `dogsled load publish`

```text
Usage: dogsled load publish [options]

Make a staged load visible: upload its files, or move its staged rows one table
per transaction

Options:
  --format <format>                                   Output format: jsonl, csv, parquet, or arrow
  --dest <dest>                                       Destination: local, gcs, s3, duckdb, ducklake, sqlite, bigquery, snowflake, postgres, mysql, mssql, databricks, clickhouse, turbopuffer, elasticsearch, chroma, or pgvector (default: "local")
  --output-dir <dir>                                  Local output directory (default: "./output")
  --gcs-bucket <bucket>                               GCS bucket name
  --gcs-prefix <prefix>                               GCS object prefix
  --s3-bucket <bucket>                                S3 bucket name
  --s3-prefix <prefix>                                S3 object prefix
  --s3-region <region>                                AWS region
  --s3-role-arn <arn>                                 AWS IAM role ARN for assume-role credentials
  --s3-external-id <id>                               AWS external ID for assume-role credentials
  --stream-subfolder <path>                           Folder added inside each stream folder for local, gcs and s3 destinations (for example data/run-1)
  --object-metadata <json>                            JSON object of text values stored as metadata on each file a copy writes to gcs and s3 destinations (for example '{"team":"data"}'); no $NAME in a value is expanded
  --db-path <path>                                    DuckDB database file path
  --ducklake-catalog-url <url>                        DuckLake catalog URL
  --ducklake-data-path <path>                         DuckLake data path
  --ducklake-alias <alias>                            DuckLake attach alias (default: "lake")
  --target-schema <schema>                            Schema for DuckDB, DuckLake, SQLite, Snowflake (default: "main")
  --project-id <id>                                   BigQuery project ID
  --dataset-id <id>                                   BigQuery dataset ID
  --location <location>                               BigQuery location
  --key-filename <path>                               BigQuery service account key file
  --bq-access-token <token>                           BigQuery pre-minted OAuth access token (mirrors dbt-bigquery oauth-secrets); takes precedence over --key-filename
  --bq-token-command <command>                        Shell command printing JSON {"access_token","expires_at"} for a refreshable BigQuery/GCS token; refreshes mid-run. Takes precedence over --bq-access-token
  --load-strategy <strategy>                          Database load strategy: append, merge, or full_refresh (overrides per-stream)
  --stream-load-strategy <stream:strategy...>         Load strategy for one stream (repeatable). Wins over --load-strategy and the SCHEMA message. (default: {})
  --stream-schema-behavior <stream:mode...>           Schema contract behavior for one stream (repeatable). Wins over --schema-behavior and the SCHEMA message. (default: {})
  --stream-table <stream:table...>                    Destination table name for one stream (repeatable). Replaces --table-prefix + stream entirely. (default: {})
  --stream-table-ownership-marker <stream:marker...>  Ownership marker for one reserved Snowflake table (repeatable). (default: {})
  --schema-behavior <mode>                            Schema contract behavior: evolve, strict, or freeze (overrides per-stream)
  --reconcile-schema <stream...>                      One-shot Snowflake schema reconciliation for a stream (repeatable; requires full_refresh) (default: [])
  --log-format <format>                               Log output format: text or json (default: "text")
  --memory-limit <size>                               DuckDB memory limit (e.g., 2GB, 512MB)
  --buffer-size <count>                               Number of records to buffer before flushing in streaming mode (default: 10000)
  --target-file-size <mb>                             Target file size in MB for BigQuery load jobs
  --staging-format <format>                           BigQuery staging format: parquet or jsonl
  --gcs-staging-bucket <bucket>                       GCS bucket for BigQuery staging files
  --gcs-staging-prefix <prefix>                       GCS object prefix for BigQuery staging files
  --max-concurrent-loads <count>                      Max concurrent load jobs
  --checkpoint-dir <path>                             Directory for saving checkpoint state
  --max-buffer-memory <size>                          Max memory for record buffers (e.g., 512MB, 2GB)
  --metrics-file <path>                               Write JSON metrics summary to this file
  --max-load-jobs <count>                             Max BigQuery load jobs before backpressure (default 9000)
  --table-prefix <prefix>                             Prefix prepended to all table names (e.g. "vantage__")
  --sf-account <account>                              Snowflake account identifier
  --sf-username <user>                                Snowflake username
  --sf-password <pass>                                Snowflake password
  --sf-access-token <token>                           Snowflake pre-minted OIDC token; forces OAUTH
  --sf-token-command <command>                        Command returning Snowflake OIDC token JSON
  --sf-workload-identity-token <env>                  Snowflake workload identity token environment variable reference
  --sf-private-key-path <path>                        Path to Snowflake private key file
  --sf-private-key-passphrase <pass>                  Passphrase for Snowflake private key
  --sf-warehouse <wh>                                 Snowflake warehouse
  --sf-database <db>                                  Snowflake database
  --sf-role <role>                                    Snowflake role
  --query-tag <tag>                                   Trusted Snowflake query tag for this run
  --postgres-host <host>                              Postgres host
  --postgres-port <port>                              Postgres port
  --postgres-database <db>                            Postgres database
  --postgres-schema <schema>                          Postgres schema (default: "public")
  --postgres-user <user>                              Postgres username
  --postgres-password <pass>                          Postgres password
  --postgres-ssl                                      Postgres SSL (default: false)
  --mysql-host <host>                                 MySQL host
  --mysql-port <port>                                 MySQL port
  --mysql-database <database>                         MySQL database name
  --mysql-user <user>                                 MySQL user
  --mysql-password <password>                         MySQL password
  --mysql-ssl                                         Use SSL for MySQL connection
  --databricks-host <host>                            Databricks server hostname
  --databricks-http-path <path>                       Databricks HTTP path
  --databricks-token <token>                          Databricks access token
  --databricks-oauth-client-id <id>                   Databricks OAuth M2M client ID
  --databricks-oauth-client-secret <secret>           Databricks OAuth M2M client secret
  --databricks-catalog <catalog>                      Databricks catalog
  --databricks-schema <schema>                        Databricks schema
  --clickhouse-host <host>                            ClickHouse host
  --clickhouse-port <port>                            ClickHouse port
  --clickhouse-database <db>                          ClickHouse database
  --clickhouse-username <user>                        ClickHouse username
  --clickhouse-password <pass>                        ClickHouse password
  --clickhouse-ssl                                    Use HTTPS for the ClickHouse connection (default: false)
  --clickhouse-vector-index                           Create a vector_similarity index for vector columns (ClickHouse 25.8+) (default: false)
  --elasticsearch-host <host>                         Elasticsearch host
  --elasticsearch-port <port>                         Elasticsearch port
  --elasticsearch-index <index>                       Elasticsearch index name
  --elasticsearch-api-key <key>                       Elasticsearch API key
  --elasticsearch-username <username>                 Elasticsearch username
  --elasticsearch-password <password>                 Elasticsearch password
  --elasticsearch-ssl                                 Use HTTPS for Elasticsearch connection (default: false)
  --elasticsearch-vector-dimension <dims>             Elasticsearch vector dimension
  --chroma-host <host>                                Chroma server hostname
  --chroma-port <port>                                Chroma port
  --chroma-tenant <tenant>                            Chroma tenant
  --chroma-database <database>                        Chroma database
  --pgvector-host <host>                              PgVector host
  --pgvector-port <port>                              PgVector port
  --pgvector-database <db>                            PgVector database
  --pgvector-schema <schema>                          PgVector schema (default: "public")
  --pgvector-user <user>                              PgVector username
  --pgvector-password <pass>                          PgVector password
  --pgvector-ssl                                      PgVector SSL (default: false)
  --vector-dimension <dim>                            Vector embedding dimension
  --vector-columns <cols>                             Comma-separated list of vector columns
  --turbopuffer-api-key <key>                         Turbopuffer API key (use $ENV_VAR)
  --turbopuffer-region <region>                       Turbopuffer region (default gcp-us-central1)
  --turbopuffer-namespace-prefix <prefix>             Prefix prepended to namespace names
  --turbopuffer-distance-metric <metric>              cosine_distance or euclidean_squared
  --turbopuffer-full-text-columns <cols>              Comma-separated string columns to index for BM25
  --load-file <path>                                  Path to a target YAML file: an integration reference with optional overrides and defaults.
  --load-integration <name>                           Destination integration name. Resolves integrations/<name>.yml. Lighter alternative to --load-file when only the integration is needed.
  --staged-dir <dir>                                  Write only to staging, in this private folder; `load publish` makes it visible later (local, gcs, s3, postgres)
  --staged-attempt <id>                               Attempt ID recorded in the staging manifest (default: random)
  --staged-deadline <time>                            ISO 8601 time used to estimate whether publish fits before the deadline
  --staged-disk-reserve <size>                        Free disk that staged files, warehouse buffers and a pipeline capture must leave, for example 8GB (8e9 bytes). Default 8GiB. 0 turns the buffer and capture checks off
  --fence <source>                                    Start each file or table only under a lease the host grants; "stdin" reads LEASE and STOP lines from stdin
  -h, --help                                          display help for command
```

#### `dogsled load discard`

```text
Usage: dogsled load discard [options]

Drop what a staged load left: its staging tables and staged files

Options:
  --format <format>                                   Output format: jsonl, csv, parquet, or arrow
  --dest <dest>                                       Destination: local, gcs, s3, duckdb, ducklake, sqlite, bigquery, snowflake, postgres, mysql, mssql, databricks, clickhouse, turbopuffer, elasticsearch, chroma, or pgvector (default: "local")
  --output-dir <dir>                                  Local output directory (default: "./output")
  --gcs-bucket <bucket>                               GCS bucket name
  --gcs-prefix <prefix>                               GCS object prefix
  --s3-bucket <bucket>                                S3 bucket name
  --s3-prefix <prefix>                                S3 object prefix
  --s3-region <region>                                AWS region
  --s3-role-arn <arn>                                 AWS IAM role ARN for assume-role credentials
  --s3-external-id <id>                               AWS external ID for assume-role credentials
  --stream-subfolder <path>                           Folder added inside each stream folder for local, gcs and s3 destinations (for example data/run-1)
  --object-metadata <json>                            JSON object of text values stored as metadata on each file a copy writes to gcs and s3 destinations (for example '{"team":"data"}'); no $NAME in a value is expanded
  --db-path <path>                                    DuckDB database file path
  --ducklake-catalog-url <url>                        DuckLake catalog URL
  --ducklake-data-path <path>                         DuckLake data path
  --ducklake-alias <alias>                            DuckLake attach alias (default: "lake")
  --target-schema <schema>                            Schema for DuckDB, DuckLake, SQLite, Snowflake (default: "main")
  --project-id <id>                                   BigQuery project ID
  --dataset-id <id>                                   BigQuery dataset ID
  --location <location>                               BigQuery location
  --key-filename <path>                               BigQuery service account key file
  --bq-access-token <token>                           BigQuery pre-minted OAuth access token (mirrors dbt-bigquery oauth-secrets); takes precedence over --key-filename
  --bq-token-command <command>                        Shell command printing JSON {"access_token","expires_at"} for a refreshable BigQuery/GCS token; refreshes mid-run. Takes precedence over --bq-access-token
  --load-strategy <strategy>                          Database load strategy: append, merge, or full_refresh (overrides per-stream)
  --stream-load-strategy <stream:strategy...>         Load strategy for one stream (repeatable). Wins over --load-strategy and the SCHEMA message. (default: {})
  --stream-schema-behavior <stream:mode...>           Schema contract behavior for one stream (repeatable). Wins over --schema-behavior and the SCHEMA message. (default: {})
  --stream-table <stream:table...>                    Destination table name for one stream (repeatable). Replaces --table-prefix + stream entirely. (default: {})
  --stream-table-ownership-marker <stream:marker...>  Ownership marker for one reserved Snowflake table (repeatable). (default: {})
  --schema-behavior <mode>                            Schema contract behavior: evolve, strict, or freeze (overrides per-stream)
  --reconcile-schema <stream...>                      One-shot Snowflake schema reconciliation for a stream (repeatable; requires full_refresh) (default: [])
  --log-format <format>                               Log output format: text or json (default: "text")
  --memory-limit <size>                               DuckDB memory limit (e.g., 2GB, 512MB)
  --buffer-size <count>                               Number of records to buffer before flushing in streaming mode (default: 10000)
  --target-file-size <mb>                             Target file size in MB for BigQuery load jobs
  --staging-format <format>                           BigQuery staging format: parquet or jsonl
  --gcs-staging-bucket <bucket>                       GCS bucket for BigQuery staging files
  --gcs-staging-prefix <prefix>                       GCS object prefix for BigQuery staging files
  --max-concurrent-loads <count>                      Max concurrent load jobs
  --checkpoint-dir <path>                             Directory for saving checkpoint state
  --max-buffer-memory <size>                          Max memory for record buffers (e.g., 512MB, 2GB)
  --metrics-file <path>                               Write JSON metrics summary to this file
  --max-load-jobs <count>                             Max BigQuery load jobs before backpressure (default 9000)
  --table-prefix <prefix>                             Prefix prepended to all table names (e.g. "vantage__")
  --sf-account <account>                              Snowflake account identifier
  --sf-username <user>                                Snowflake username
  --sf-password <pass>                                Snowflake password
  --sf-access-token <token>                           Snowflake pre-minted OIDC token; forces OAUTH
  --sf-token-command <command>                        Command returning Snowflake OIDC token JSON
  --sf-workload-identity-token <env>                  Snowflake workload identity token environment variable reference
  --sf-private-key-path <path>                        Path to Snowflake private key file
  --sf-private-key-passphrase <pass>                  Passphrase for Snowflake private key
  --sf-warehouse <wh>                                 Snowflake warehouse
  --sf-database <db>                                  Snowflake database
  --sf-role <role>                                    Snowflake role
  --query-tag <tag>                                   Trusted Snowflake query tag for this run
  --postgres-host <host>                              Postgres host
  --postgres-port <port>                              Postgres port
  --postgres-database <db>                            Postgres database
  --postgres-schema <schema>                          Postgres schema (default: "public")
  --postgres-user <user>                              Postgres username
  --postgres-password <pass>                          Postgres password
  --postgres-ssl                                      Postgres SSL (default: false)
  --mysql-host <host>                                 MySQL host
  --mysql-port <port>                                 MySQL port
  --mysql-database <database>                         MySQL database name
  --mysql-user <user>                                 MySQL user
  --mysql-password <password>                         MySQL password
  --mysql-ssl                                         Use SSL for MySQL connection
  --databricks-host <host>                            Databricks server hostname
  --databricks-http-path <path>                       Databricks HTTP path
  --databricks-token <token>                          Databricks access token
  --databricks-oauth-client-id <id>                   Databricks OAuth M2M client ID
  --databricks-oauth-client-secret <secret>           Databricks OAuth M2M client secret
  --databricks-catalog <catalog>                      Databricks catalog
  --databricks-schema <schema>                        Databricks schema
  --clickhouse-host <host>                            ClickHouse host
  --clickhouse-port <port>                            ClickHouse port
  --clickhouse-database <db>                          ClickHouse database
  --clickhouse-username <user>                        ClickHouse username
  --clickhouse-password <pass>                        ClickHouse password
  --clickhouse-ssl                                    Use HTTPS for the ClickHouse connection (default: false)
  --clickhouse-vector-index                           Create a vector_similarity index for vector columns (ClickHouse 25.8+) (default: false)
  --elasticsearch-host <host>                         Elasticsearch host
  --elasticsearch-port <port>                         Elasticsearch port
  --elasticsearch-index <index>                       Elasticsearch index name
  --elasticsearch-api-key <key>                       Elasticsearch API key
  --elasticsearch-username <username>                 Elasticsearch username
  --elasticsearch-password <password>                 Elasticsearch password
  --elasticsearch-ssl                                 Use HTTPS for Elasticsearch connection (default: false)
  --elasticsearch-vector-dimension <dims>             Elasticsearch vector dimension
  --chroma-host <host>                                Chroma server hostname
  --chroma-port <port>                                Chroma port
  --chroma-tenant <tenant>                            Chroma tenant
  --chroma-database <database>                        Chroma database
  --pgvector-host <host>                              PgVector host
  --pgvector-port <port>                              PgVector port
  --pgvector-database <db>                            PgVector database
  --pgvector-schema <schema>                          PgVector schema (default: "public")
  --pgvector-user <user>                              PgVector username
  --pgvector-password <pass>                          PgVector password
  --pgvector-ssl                                      PgVector SSL (default: false)
  --vector-dimension <dim>                            Vector embedding dimension
  --vector-columns <cols>                             Comma-separated list of vector columns
  --turbopuffer-api-key <key>                         Turbopuffer API key (use $ENV_VAR)
  --turbopuffer-region <region>                       Turbopuffer region (default gcp-us-central1)
  --turbopuffer-namespace-prefix <prefix>             Prefix prepended to namespace names
  --turbopuffer-distance-metric <metric>              cosine_distance or euclidean_squared
  --turbopuffer-full-text-columns <cols>              Comma-separated string columns to index for BM25
  --load-file <path>                                  Path to a target YAML file: an integration reference with optional overrides and defaults.
  --load-integration <name>                           Destination integration name. Resolves integrations/<name>.yml. Lighter alternative to --load-file when only the integration is needed.
  --staged-dir <dir>                                  Write only to staging, in this private folder; `load publish` makes it visible later (local, gcs, s3, postgres)
  --staged-attempt <id>                               Attempt ID recorded in the staging manifest (default: random)
  --staged-deadline <time>                            ISO 8601 time used to estimate whether publish fits before the deadline
  --staged-disk-reserve <size>                        Free disk that staged files, warehouse buffers and a pipeline capture must leave, for example 8GB (8e9 bytes). Default 8GiB. 0 turns the buffer and capture checks off
  -h, --help                                          display help for command
```

#### `dogsled load assert`

```text
Usage: dogsled load assert [options]

Run SQL assertions against a DuckDB or BigQuery destination

Options:
  --checks <path>        YAML file containing named SQL checks
  --dest <dest>          Destination: duckdb or bigquery (default: duckdb)
  --db-path <path>       DuckDB database file path
  --project-id <id>      BigQuery project ID
  --dataset-id <id>      BigQuery dataset ID (accepted for CLI compatibility)
  --location <location>  BigQuery location
  --key-filename <path>  BigQuery service account key file
  --json                 Emit results as JSON
  --yaml                 Emit results as YAML
  -h, --help             display help for command
```

#### `dogsled load check`

```text
Usage: dogsled load check [options]

Validate destination connectivity and permissions

Options:
  --dest <dest>                        Destination: duckdb, ducklake, sqlite,
                                       bigquery, snowflake, postgres, mysql,
                                       databricks, mssql, clickhouse,
                                       turbopuffer, elasticsearch, chroma,
                                       pgvector, gcs, local, or s3
  --db-path <path>                     DuckDB database file path
  --ducklake-catalog-url <url>         DuckLake catalog URL
  --ducklake-data-path <path>          DuckLake data path override
  --ducklake-alias <alias>             DuckLake attach alias
  --project-id <id>                    BigQuery project ID
  --dataset-id <id>                    BigQuery dataset ID
  --location <location>                BigQuery location
  --key-filename <path>                BigQuery service account key file
  --gcs-bucket <bucket>                GCS bucket name
  --output-dir <path>                  Local output directory path
  --s3-bucket <bucket>                 S3 bucket name
  --s3-region <region>                 AWS region
  --s3-role-arn <arn>                  AWS IAM role ARN for cross-account access
  --s3-external-id <id>                External ID for S3 role assumption
  --sf-account <account>               Snowflake account identifier
  --sf-username <user>                 Snowflake username
  --sf-password <pass>                 Snowflake password
  --sf-private-key-path <path>         Path to Snowflake private key file
  --sf-warehouse <wh>                  Snowflake warehouse
  --sf-database <db>                   Snowflake database
  --sf-role <role>                     Snowflake role
  --postgres-host <host>               Postgres host
  --postgres-port <port>               Postgres port
  --postgres-database <db>             Postgres database
  --postgres-schema <schema>           Postgres schema
  --postgres-user <user>               Postgres username
  --postgres-password <pass>           Postgres password
  --postgres-ssl                       Postgres SSL
  --mysql-host <host>                  MySQL host
  --mysql-port <port>                  MySQL port
  --mysql-database <database>          MySQL database name
  --mysql-user <user>                  MySQL user
  --mysql-password <password>          MySQL password
  --mysql-ssl                          Use SSL for MySQL connection
  --databricks-host <host>             Databricks server hostname
  --databricks-http-path <path>        Databricks HTTP path
  --databricks-token <token>           Databricks access token
  --databricks-catalog <catalog>       Databricks catalog
  --databricks-schema <schema>         Databricks schema
  --mssql-host <host>                  MSSQL host
  --mssql-port <port>                  MSSQL port
  --mssql-database <database>          MSSQL database name
  --mssql-schema <schema>              MSSQL schema
  --mssql-username <username>          MSSQL username
  --mssql-password <password>          MSSQL password
  --mssql-encrypt                      Use encryption for MSSQL connection
  --mssql-trust-server-certificate     Trust MSSQL server certificate
  --pgvector-host <host>               PgVector host
  --pgvector-port <port>               PgVector port
  --pgvector-database <database>       PgVector database
  --pgvector-schema <schema>           PgVector schema
  --pgvector-user <user>               PgVector username
  --pgvector-password <password>       PgVector password
  --pgvector-ssl                       Use SSL for PgVector connection
  --clickhouse-host <host>             ClickHouse host
  --clickhouse-port <port>             ClickHouse port
  --clickhouse-database <database>     ClickHouse database
  --clickhouse-username <username>     ClickHouse username
  --clickhouse-password <password>     ClickHouse password
  --clickhouse-ssl                     Use HTTPS for the ClickHouse connection
  --turbopuffer-api-key <key>          Turbopuffer API key
  --turbopuffer-region <region>        Turbopuffer region
  --elasticsearch-host <host>          Elasticsearch host
  --elasticsearch-port <port>          Elasticsearch port
  --elasticsearch-api-key <key>        Elasticsearch API key
  --elasticsearch-username <username>  Elasticsearch username
  --elasticsearch-password <password>  Elasticsearch password
  --chroma-host <host>                 Chroma host
  --chroma-port <port>                 Chroma port
  --chroma-tenant <tenant>             Chroma tenant
  --chroma-database <database>         Chroma database
  -h, --help                           display help for command
```

#### `dogsled load query`

```text
Usage: dogsled load query [options] <sql>

Run a SQL query against a DuckDB or BigQuery database and print results

Arguments:
  sql                    SQL query to execute

Options:
  --dest <dest>          Destination: duckdb or bigquery (default: duckdb)
  --db-path <path>       DuckDB database file path
  --project-id <id>      BigQuery project ID
  --dataset-id <id>      BigQuery dataset ID (accepted for CLI compatibility)
  --location <location>  BigQuery location
  --key-filename <path>  BigQuery service account key file
  --yaml                 Emit results as YAML (overrides auto-JSON detection)
  -h, --help             display help for command
```

#### `dogsled load vector-labels`

```text
Usage: dogsled load vector-labels [options]

Internal step of a pipeline run with vector column instructions: read the labels
of its vector columns and print which take vectors (snowflake, bigquery,
postgres, clickhouse, databricks)

Options:
  --format <format>                                   Output format: jsonl, csv, parquet, or arrow
  --dest <dest>                                       Destination: local, gcs, s3, duckdb, ducklake, sqlite, bigquery, snowflake, postgres, mysql, mssql, databricks, clickhouse, turbopuffer, elasticsearch, chroma, or pgvector (default: "local")
  --output-dir <dir>                                  Local output directory (default: "./output")
  --gcs-bucket <bucket>                               GCS bucket name
  --gcs-prefix <prefix>                               GCS object prefix
  --s3-bucket <bucket>                                S3 bucket name
  --s3-prefix <prefix>                                S3 object prefix
  --s3-region <region>                                AWS region
  --s3-role-arn <arn>                                 AWS IAM role ARN for assume-role credentials
  --s3-external-id <id>                               AWS external ID for assume-role credentials
  --stream-subfolder <path>                           Folder added inside each stream folder for local, gcs and s3 destinations (for example data/run-1)
  --object-metadata <json>                            JSON object of text values stored as metadata on each file a copy writes to gcs and s3 destinations (for example '{"team":"data"}'); no $NAME in a value is expanded
  --db-path <path>                                    DuckDB database file path
  --ducklake-catalog-url <url>                        DuckLake catalog URL
  --ducklake-data-path <path>                         DuckLake data path
  --ducklake-alias <alias>                            DuckLake attach alias (default: "lake")
  --target-schema <schema>                            Schema for DuckDB, DuckLake, SQLite, Snowflake (default: "main")
  --project-id <id>                                   BigQuery project ID
  --dataset-id <id>                                   BigQuery dataset ID
  --location <location>                               BigQuery location
  --key-filename <path>                               BigQuery service account key file
  --bq-access-token <token>                           BigQuery pre-minted OAuth access token (mirrors dbt-bigquery oauth-secrets); takes precedence over --key-filename
  --bq-token-command <command>                        Shell command printing JSON {"access_token","expires_at"} for a refreshable BigQuery/GCS token; refreshes mid-run. Takes precedence over --bq-access-token
  --load-strategy <strategy>                          Database load strategy: append, merge, or full_refresh (overrides per-stream)
  --stream-load-strategy <stream:strategy...>         Load strategy for one stream (repeatable). Wins over --load-strategy and the SCHEMA message. (default: {})
  --stream-schema-behavior <stream:mode...>           Schema contract behavior for one stream (repeatable). Wins over --schema-behavior and the SCHEMA message. (default: {})
  --stream-table <stream:table...>                    Destination table name for one stream (repeatable). Replaces --table-prefix + stream entirely. (default: {})
  --stream-table-ownership-marker <stream:marker...>  Ownership marker for one reserved Snowflake table (repeatable). (default: {})
  --schema-behavior <mode>                            Schema contract behavior: evolve, strict, or freeze (overrides per-stream)
  --reconcile-schema <stream...>                      One-shot Snowflake schema reconciliation for a stream (repeatable; requires full_refresh) (default: [])
  --log-format <format>                               Log output format: text or json (default: "text")
  --memory-limit <size>                               DuckDB memory limit (e.g., 2GB, 512MB)
  --buffer-size <count>                               Number of records to buffer before flushing in streaming mode (default: 10000)
  --target-file-size <mb>                             Target file size in MB for BigQuery load jobs
  --staging-format <format>                           BigQuery staging format: parquet or jsonl
  --gcs-staging-bucket <bucket>                       GCS bucket for BigQuery staging files
  --gcs-staging-prefix <prefix>                       GCS object prefix for BigQuery staging files
  --max-concurrent-loads <count>                      Max concurrent load jobs
  --checkpoint-dir <path>                             Directory for saving checkpoint state
  --max-buffer-memory <size>                          Max memory for record buffers (e.g., 512MB, 2GB)
  --metrics-file <path>                               Write JSON metrics summary to this file
  --max-load-jobs <count>                             Max BigQuery load jobs before backpressure (default 9000)
  --table-prefix <prefix>                             Prefix prepended to all table names (e.g. "vantage__")
  --sf-account <account>                              Snowflake account identifier
  --sf-username <user>                                Snowflake username
  --sf-password <pass>                                Snowflake password
  --sf-access-token <token>                           Snowflake pre-minted OIDC token; forces OAUTH
  --sf-token-command <command>                        Command returning Snowflake OIDC token JSON
  --sf-workload-identity-token <env>                  Snowflake workload identity token environment variable reference
  --sf-private-key-path <path>                        Path to Snowflake private key file
  --sf-private-key-passphrase <pass>                  Passphrase for Snowflake private key
  --sf-warehouse <wh>                                 Snowflake warehouse
  --sf-database <db>                                  Snowflake database
  --sf-role <role>                                    Snowflake role
  --query-tag <tag>                                   Trusted Snowflake query tag for this run
  --postgres-host <host>                              Postgres host
  --postgres-port <port>                              Postgres port
  --postgres-database <db>                            Postgres database
  --postgres-schema <schema>                          Postgres schema (default: "public")
  --postgres-user <user>                              Postgres username
  --postgres-password <pass>                          Postgres password
  --postgres-ssl                                      Postgres SSL (default: false)
  --mysql-host <host>                                 MySQL host
  --mysql-port <port>                                 MySQL port
  --mysql-database <database>                         MySQL database name
  --mysql-user <user>                                 MySQL user
  --mysql-password <password>                         MySQL password
  --mysql-ssl                                         Use SSL for MySQL connection
  --databricks-host <host>                            Databricks server hostname
  --databricks-http-path <path>                       Databricks HTTP path
  --databricks-token <token>                          Databricks access token
  --databricks-oauth-client-id <id>                   Databricks OAuth M2M client ID
  --databricks-oauth-client-secret <secret>           Databricks OAuth M2M client secret
  --databricks-catalog <catalog>                      Databricks catalog
  --databricks-schema <schema>                        Databricks schema
  --clickhouse-host <host>                            ClickHouse host
  --clickhouse-port <port>                            ClickHouse port
  --clickhouse-database <db>                          ClickHouse database
  --clickhouse-username <user>                        ClickHouse username
  --clickhouse-password <pass>                        ClickHouse password
  --clickhouse-ssl                                    Use HTTPS for the ClickHouse connection (default: false)
  --clickhouse-vector-index                           Create a vector_similarity index for vector columns (ClickHouse 25.8+) (default: false)
  --elasticsearch-host <host>                         Elasticsearch host
  --elasticsearch-port <port>                         Elasticsearch port
  --elasticsearch-index <index>                       Elasticsearch index name
  --elasticsearch-api-key <key>                       Elasticsearch API key
  --elasticsearch-username <username>                 Elasticsearch username
  --elasticsearch-password <password>                 Elasticsearch password
  --elasticsearch-ssl                                 Use HTTPS for Elasticsearch connection (default: false)
  --elasticsearch-vector-dimension <dims>             Elasticsearch vector dimension
  --chroma-host <host>                                Chroma server hostname
  --chroma-port <port>                                Chroma port
  --chroma-tenant <tenant>                            Chroma tenant
  --chroma-database <database>                        Chroma database
  --pgvector-host <host>                              PgVector host
  --pgvector-port <port>                              PgVector port
  --pgvector-database <db>                            PgVector database
  --pgvector-schema <schema>                          PgVector schema (default: "public")
  --pgvector-user <user>                              PgVector username
  --pgvector-password <pass>                          PgVector password
  --pgvector-ssl                                      PgVector SSL (default: false)
  --vector-dimension <dim>                            Vector embedding dimension
  --vector-columns <cols>                             Comma-separated list of vector columns
  --turbopuffer-api-key <key>                         Turbopuffer API key (use $ENV_VAR)
  --turbopuffer-region <region>                       Turbopuffer region (default gcp-us-central1)
  --turbopuffer-namespace-prefix <prefix>             Prefix prepended to namespace names
  --turbopuffer-distance-metric <metric>              cosine_distance or euclidean_squared
  --turbopuffer-full-text-columns <cols>              Comma-separated string columns to index for BM25
  --load-file <path>                                  Path to a target YAML file: an integration reference with optional overrides and defaults.
  --load-integration <name>                           Destination integration name. Resolves integrations/<name>.yml. Lighter alternative to --load-file when only the integration is needed.
  --vector-request <path>                             JSON file with the vector columns and host instructions
  -h, --help                                          display help for command
```

### `dogsled model`

```text
Usage: dogsled model [options] [command]

Modeling commands

Options:
  -v, --verbose       Verbose output
  -q, --quiet         Suppress non-error output
  -h, --help          display help for command

Commands:
  compile [args...]   Compile YAML specs into warehouse SQL
  dry-run [args...]   Inline draft model deps and execute against the warehouse
                      without persisting
  generate [args...]  Generate Model Spec YAML model specs from existing SQL
  run [args...]       Compile and execute models in DAG order
  profile [args...]   Profile warehouse table data and suggest cleaning
  test [args...]      Generate test SQL from model definitions
  expect [args...]    Compile or run model expectations
  lineage [args...]   Show model dependency lineage
  init [args...]      Scaffold a new project with example files
  validate [args...]  Validate model specs for correctness
  seed [args...]      Manage reference data (seeds)
  models [args...]    Browse and install prebuilt model bundles
  ossie [args...]     Import and export Ossie with native Dogsled models
  help [command]      display help for command
```

#### `dogsled model compile`

```text
Usage: dogsled model compile [options] [model...]

Compile YAML specs into warehouse SQL DDL

Arguments:
  model                   Model names to compile (default: all)

Options:
  -o, --output <dir>      Write SQL files to a directory (default: stdout)
  --include-metadata      Emit metrics.json / relationships.json /
                          entity-relationships.json / vqs.json alongside SQL
                          (requires --output)
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  -h, --help              display help for command
```

#### `dogsled model dry-run`

```text
Usage: dogsled model dry-run [options] [draft...]

Execute models against the warehouse without persisting (inlines draft deps as
CTEs). Wraps each compiled SELECT in a sandbox-safe envelope and runs it via the
integration runner.

Arguments:
  draft                   Model names to inline as CTEs (defaults to every model
                          in the integration)

Options:
  -t, --targets <names>   Subset to actually execute (comma-separated or
                          repeatable; defaults to the draft set) (default: [])
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --mode <mode>           Envelope mode: parse | limit0 | sample (default:
                          limit0) (default: "limit0")
  --row-limit <n>         Row limit for `sample` mode (default: 10)
  --secrets <path>        YAML file with secret overrides for integration
                          credentials
  --json                  Emit a single JSON payload to stdout
  --yaml                  Emit a YAML payload to stdout
  -h, --help              display help for command
```

#### `dogsled model generate`

```text
Usage: dogsled model generate [options]

Generate Model Spec YAML model specs from existing SQL (Snowflake views only)

Options:
  --fromsql <file>               Path to the SQL file to convert into Model Spec
                                 models (or `-` to read from stdin)
  --sqldialect <dialect>         SQL dialect of the input file (supported:
                                 snowflake) (default: "snowflake")
  -s, --sources <path...>        Source spec file(s) or directory containing
                                 source YAMLs (required)
  -o, --output <dir>             Write YAML files to a directory (default:
                                 stdout)
  -n, --name <name>              Override the head model name (default: derived
                                 from filename)
  -d, --description <text>       Description for the head model
  --cte-prefix <prefix>          Prefix for ephemeral models lifted from CTEs
                                 (default: <name>__)
  --default-connection <handle>  Default connection used when source.table
                                 matches by short name only
  -h, --help                     display help for command
```

#### `dogsled model run`

```text
Usage: dogsled model run [models...] [options]

Run models in dependency order.

  -i, --integration <handle>       Select an integration
  --full-refresh                   Rebuild models
  --dry-run                        Show the plan without execution
  --secrets <path>                  Load secret environment values
  --project-root <path>             Select the Dogsled Project root
  --agent-allow-billable-source <ref>  Allow paid queries for this source (repeatable)
  --agent-executor <path|typesafe>  Local executor module or built-in Jev classification
  --agent-run-id <id>               Run identity (default: new UUID)
  --agent-resume                    Resume the explicit run ID
  --agent-retry-failed              With --agent-resume, retry assignments saved as not retryable
  --agent-max-cost <usd>            Cost cap for this invocation (overrides limits.max_cost_usd)
  --agent-tokens-per-assignment <n>  Deprecated; ignored by new runs
  --agent-concurrency <n>           Active assignments, 1–64 (default: 1)
  --agent-min-dispatch-interval-ms <n>  Delay between starts, 0–60000 ms (default: 0)
  --json / --yaml                   Structured result output
  -q, --quiet                       Suppress progress
  -v, --verbose                     Show details
```

#### `dogsled model profile`

```text
Usage: dogsled model profile [options] [args...]

Profile a warehouse table and emit confidence-scored inferences

Arguments:
  args                       Either <table> or suggest cleaning <table>

Options:
  --integration <handle>     Active integration handle (the name of a type:
                             integration file; required when more than one
                             integration is defined)
  --runner <path>            Optional query-capable SQL runner module
  --secrets <path>           Optional YAML file overlaying env-var values on top
                             of process.env
  --sample-size <rows>       Rows to sample for inference (default: 500)
  --confidence-min <number>  Only include inferences at or above this confidence
  --json                     Output a single JSONL-compatible profile payload
  -h, --help                 display help for command
```

#### `dogsled model test`

```text
Usage: dogsled model test [options] [model...]

Generate test SQL from model test definitions

Arguments:
  model                   Model names to test (default: all)

Options:
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  -h, --help              display help for command
```

#### `dogsled model expect`

```text
Usage: dogsled model expect [options] [command]

Compile or run model expectations

Options:
  -h, --help      display help for command

Commands:
  run [options]   Compile expectation sentinel SQL or execute it with a query
                  runner
  help [command]  display help for command
```

#### `dogsled model expect run`

```text
Usage: dogsled model expect run [options]

Compile expectation sentinel SQL or execute it with a query runner

Options:
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --model <name>          Run expectations for one model
  --runner <path>         Path to SQL runner module with query(sql)
  --json                  Output results as JSON to stdout
  -h, --help              display help for command
```

#### `dogsled model lineage`

```text
Usage: dogsled model lineage [options] [model...]

Show model dependency lineage with trust tiers

Arguments:
  model                    Model names to show (default: all)

Options:
  --integration <handle>   Active integration handle (the name of a type:
                           integration file; required when more than one
                           integration is defined)
  --json                   Output results as JSON to stdout
  --yaml                   Output results as YAML to stdout
  --column <model.column>  Show column-level lineage for a single model column
  -h, --help               display help for command
```

#### `dogsled model init`

```text
Usage: dogsled model init [options] [directory]

Scaffold a new project with example source and model files

Arguments:
  directory   Project directory (default: current directory)

Options:
  -h, --help  display help for command
```

#### `dogsled model validate`

```text
Usage: dogsled model validate [options] [model...]

Validate model specs for correctness without generating SQL

Arguments:
  model                    Model names to validate (default: all)

Options:
  --no-strict              Allow implicit raw_sql fallbacks
  --semantic-check [mode]  Warn on missing or divergent semantic metadata; use
                           --semantic-check=strict to fail validation
  --integration <handle>   Active integration handle (the name of a type:
                           integration file; required when more than one
                           integration is defined)
  -h, --help               display help for command
```

#### `dogsled model seed`

```text
Usage: dogsled model seed [options] [command]

Manage reference data (seeds)

Options:
  -h, --help          display help for command

Commands:
  init <name>         Scaffold a new seed spec and CSV
  validate [options]  Validate seed specs and CSV files
  load [options]      Compile seed SQL or execute it with a runner
  diff [options]      Compare warehouse table with local CSV
  help [command]      display help for command
```

#### `dogsled model seed init`

```text
Usage: dogsled model seed init [options] <name>

Scaffold a new seed spec and CSV

Arguments:
  name        Seed name

Options:
  -h, --help  display help for command
```

#### `dogsled model seed validate`

```text
Usage: dogsled model seed validate [options]

Validate seed specs and CSV files

Options:
  --dir <path>  Override the seed folder relative to the Project root
  --json        Output results as JSON to stdout
  -h, --help    display help for command
```

#### `dogsled model seed load`

```text
Usage: dogsled model seed load [options]

Compile seed SQL or execute it with a runner

Options:
  --json            Output results as JSON to stdout
  --runner <path>   Path to SQL runner module
  --dir <path>      Override the seed folder relative to the Project root
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled model seed diff`

```text
Usage: dogsled model seed diff [options]

Compare warehouse table with local CSV

Options:
  --json            Output results as JSON to stdout
  --runner <path>   Path to SQL runner module with query(sql)
  --dir <path>      Override the seed folder relative to the Project root
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled model models`

```text
Usage: dogsled model models [options] [command]

Browse and install prebuilt Dogsled model packages

Options:
  --json                       Output results as JSON to stdout
  -h, --help                   display help for command

Commands:
  list                         List available prebuilt model packages
  info <package>               Show detail for a prebuilt model package
  install [options] <package>  Install a prebuilt model package into the current
                               Model Spec project
  help [command]               display help for command
```

#### `dogsled model models list`

```text
Usage: dogsled model models list [options]

List available prebuilt model packages

Options:
  -h, --help  display help for command
```

#### `dogsled model models info`

```text
Usage: dogsled model models info [options] <package>

Show detail for a prebuilt model package

Arguments:
  package     Model package name

Options:
  -h, --help  display help for command
```

#### `dogsled model models install`

```text
Usage: dogsled model models install [options] <package>

Install a prebuilt model package into the current Model Spec project

Arguments:
  package                    Model package name

Options:
  --schema <name>            Raw source schema name to use in installed source
                             specs (default: "raw")
  --sources-dir <dir>        Directory for source specs (default: "sources")
  --models-dir <dir>         Directory for model specs (default: "models")
  --metrics-dir <dir>        Directory for metric specs (default: "metrics")
  --relationships-dir <dir>  Directory for relationship specs (default:
                             "relationships")
  --overwrite                Overwrite existing files if they already exist
  -h, --help                 display help for command
```

#### `dogsled model ossie`

```text
Usage: dogsled model ossie [options] [command]

Import/export Ossie using native Dogsled files and DOGSLED extensions

Options:
  -h, --help                       display help for command

Commands:
  import [options] <files...>      Preview native files; --out writes to a new
                                   directory (incomplete drafts remain invalid)
  export [options] [selectors...]  Convert selected native sources and models to
                                   one Ossie YAML document
  help [command]                   display help for command
```

#### `dogsled model ossie import`

```text
Usage: dogsled model ossie import [options] <files...>

Preview native files; --out writes to a new directory (incomplete drafts remain
invalid)

Options:
  --connection <handle>       Default connection for unresolved sources
  --bind <dataset=handle>     Bind one dataset to a connection (default: [])
  --map-connection <old=new>  Map an imported connection handle (default: [])
  --project <directory>       Validate connection handles against a Dogsled
                              project
  --out <directory>           New output directory; existing paths are never
                              overwritten
  --strict                    Block readiness and writes when the conversion
                              loses meaning
  --human                     Readable conversion report
  --json                      JSON conversion report (default)
  --yaml                      YAML conversion report
  -h, --help                  display help for command
```

#### `dogsled model ossie export`

```text
Usage: dogsled model ossie export [options] [selectors...]

Convert selected native sources and models to one Ossie YAML document

Options:
  --project <directory>      Native Dogsled project directory (default: ".")
  --name <name>              Ossie semantic model name
  --all                      Export every supported source and model
  --ossie-version <version>  Ossie version: 0.1.1 (default) or 0.2.0.dev0
                             (default: "0.1.1")
  --vendor <name>            vendor_name for Dogsled extensions (default:
                             DOGSLED); import reads only DOGSLED
  --out <file>               New YAML file; existing paths are never overwritten
  --strict                   Block writes when the conversion loses meaning
  --human                    Readable conversion report
  --json                     JSON conversion report (default)
  --yaml                     YAML conversion report
  -h, --help                 display help for command
```

### `dogsled query`

```text
Usage: dogsled query [options] <sql>

Run a SQL query against a DuckDB or BigQuery database

Options:
  --dest <dest>          Destination: duckdb or bigquery (default: duckdb)
  --db-path <path>       DuckDB database file path
  --project-id <id>      BigQuery project ID
  --dataset-id <id>      BigQuery dataset ID
  --location <location>  BigQuery location
  --key-filename <path>  BigQuery service account key file
  --yaml                 Emit results as YAML (overrides auto-JSON detection)
  -h, --help             display help for command
```

### `dogsled source-query`

```text
Usage: dogsled source-query [options] <sql...>

Run a SQL query over sources.* with lazy API resource materialization

Options:
  --project-root <path>  Dogsled Project root (default: current directory)
  -h, --help             display help for command
```

### `dogsled vq`

```text
Usage: dogsled vq [options] [command] <name>

Run parameterized verified queries

Arguments:
  name                    Name of the verified query to run

Options:
  --project-root <path>   Dogsled Project root (default: current directory)
  --param <name=value>    VQ parameter value
  --session <name=value>  VQ session context value
  --vqs-dir <dir>         Only read VQ files from this directory (default: every
                          type: vq file in the project)
  -h, --help              display help for command

Commands:
  run [options] <name>    (deprecated) Use `vq <name>` directly
```

#### `dogsled vq run`

```text
Usage: dogsled vq run [options] <name>

(deprecated) Use `vq <name>` directly

Options:
  --param <name=value>    VQ parameter value
  --session <name=value>  VQ session context value
  --vqs-dir <dir>         Only read VQ files from this directory (default: every
                          type: vq file in the project)
  -h, --help              display help for command
```

### `dogsled sync`

```text
Usage: dogsled sync [options] [command]

Run outbound sync actions from warehouse projections

Options:
  -h, --help                 display help for command

Commands:
  list [options]             List sync specs in the current project
  validate [options] [name]  Validate one sync spec or all sync specs
  run [options] <name>       Run a sync end-to-end with durable local state
  help [command]             display help for command
```

#### `dogsled sync list`

```text
Usage: dogsled sync list [options]

List sync specs in the current project

Options:
  --project-root <path>  Dogsled Project root (default: current directory)
  --yaml                 Emit results as YAML
  -h, --help             display help for command
```

#### `dogsled sync validate`

```text
Usage: dogsled sync validate [options] [name]

Validate one sync spec or all sync specs

Options:
  --project-root <path>  Dogsled Project root (default: current directory)
  --yaml                 Emit results as YAML
  -h, --help             display help for command
```

#### `dogsled sync run`

```text
Usage: dogsled sync run [options] <name>

Run a sync end-to-end with durable local state

Options:
  --project-root <path>  Dogsled Project root (default: current directory)
  --dry-run              Validate and dispatch without writing receipts or
                         checkpoint state (default: false)
  --limit <n>            Maximum records to process
  --state-dir <path>     State directory under the project root
  --yaml                 Emit summary as YAML
  -h, --help             display help for command
```

### `dogsled entity-graph`

```text
Usage: dogsled entity-graph [options] [command]

Entity graph commands

Options:
  -v, --verbose            Verbose output
  -q, --quiet              Suppress non-error output
  -h, --help               display help for command

Commands:
  activate [args...]       Dispatch entity projection records
  audit [args...]          Audit log inspection and verification
  build [args...]          Run the entity graph build orchestrator
  relate [args...]         Entity relationship plane commands
  object [args...]         Entity object registry commands
  explain [args...]        Explain entity graph subjects
  forget [args...]         Forget source records from entity graph surfaces
  get [args...]            Read a golden entity by entity ID
  lineage [args...]        Column-level lineage commands
  match [args...]          Lookup, assign, or stage records against an entity
                           graph
  mentions [args...]       Document mention review exports
  pii [args...]            PII detection and policy suggestion commands
  policy [args...]         Validate and evaluate entity-graph policy specs
  relationships [args...]  Relationship extraction review and compaction
                           workflows
  resolve [args...]        Entity resolution pipeline commands
  review [args...]         Review export/import for entity resolution
  serve [args...]          Serve the entity graph HTTP data access API
  status [args...]         Entity graph contract surface status
  survivorship [args...]   Golden-record survivorship rules
  truthset [args...]       Threshold regression with labeled pairs
  agent [args...]          Agent-native entity graph task orchestration
  quickstart [args...]     Compile, validate, and stage a starter resolution
                           project
  fixtures [args...]       List or copy bundled entity graph fixtures
  scaffold [args...]       Generate starter entity graph spec files
  diff [args...]           Diff local entity graph specs against a Git ref
  suggest [args...]        Suggest review thresholds or other tuning parameters
  help [command]           display help for command
```

#### `dogsled entity-graph activate`

```text
Usage: dogsled entity-graph activate [options] [command] <sync_name>

Dispatch projection records to an external API via an action spec

Options:
  --action <path>                      Path to action YAML spec
  --action-name <qualified>            Registry action name such as
                                       salesforce/upsert_contact
  --integration <path>                 Path to integration YAML spec (required
                                       for api transport)
  --projection <fq_table>              Fully-qualified projection table
                                       (overrides --entity/--schema)
  --entity <name>                      Entity name (used to compute projection
                                       table name)
  --schema <schema>                    Schema where the projection table lives
  --runner <path>                      Path to SQL runner module (must implement
                                       query and run)
  --dry-run                            Validate without making HTTP calls
  --limit <n>                          Max records to read from projection
  --consecutive-failure-threshold <n>  Abort after N consecutive dispatch
                                       failures
  --policy-file <path>                 Path to policy YAML spec (overrides
                                       --spec-dir auto-discovery)
  --spec-dir <dir>                     Directory to discover *.policy.yml files
  --contract-schema <name>             Entity graph audit schema (default:
                                       "entity_graph")
  --dialect <name>                     Compiler target (choices: "snowflake",
                                       "bigquery", "postgres", "databricks",
                                       "mysql", "duckdb", "clickhouse",
                                       "pgvector", "redshift")
  --json                               Emit JSON summary (protocol RECORDs
                                       always go to stdout)
  --verbose                            Enable verbose output
  --quiet                              Suppress non-error output
  -h, --help                           display help for command

Commands:
  receipts [options]                   Query activation dispatch/receipt events
                                       from the audit log
```

#### `dogsled entity-graph activate receipts`

```text
Usage: dogsled entity-graph activate receipts [options]

Query activation dispatch/receipt events from the audit log

Options:
  --sync <name>             Filter by sync name
  --since <iso_timestamp>   Filter events on or after this timestamp
  --status <value>          Filter by activation status (choices: "succeeded",
                            "failed", "skipped")
  --limit <n>               Max rows to return
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph audit schema (default: "entity_graph")
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  --json                    Output as JSON
  --verbose                 Enable verbose output
  --quiet                   Suppress non-error output
  -h, --help                display help for command
```

#### `dogsled entity-graph audit`

```text
Usage: dogsled entity-graph audit [options] [command]

Entity graph audit log commands

Options:
  -h, --help        display help for command

Commands:
  list [options]    List audit events
  verify [options]  Verify audit log continuity checks
  help [command]    display help for command
```

#### `dogsled entity-graph audit list`

```text
Usage: dogsled entity-graph audit list [options]

List audit events

Options:
  --cluster-id <value>      Filter by cluster ID
  --subject-id <value>      Filter by subject ID
  --category <value>        Filter by audit category (choices: "mutation",
                            "decision", "dispatch")
  --subject-type <value>    Filter by subject type
  --payload-kind <value>    Filter by audit payload kind
  --limit <n>               Maximum number of events
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph contract schema (default:
                            "entity_graph")
  --json                    Output results as JSON
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command
```

#### `dogsled entity-graph audit verify`

```text
Usage: dogsled entity-graph audit verify [options]

Verify audit log continuity checks

Options:
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph contract schema (default:
                            "entity_graph")
  --json                    Output results as JSON
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command
```

#### `dogsled entity-graph build`

```text
Usage: dogsled entity-graph build [options] [entity...]

Run resolve, cluster, profile, and colocated survivorship specs

Arguments:
  entity            Entity names to build (default: all)

Options:
  --runner <path>   Path to SQL runner module
  --dry-run         Show the execution plan without executing
  --incremental     Run resolve steps incrementally when resolve_state matches
                    (default: false)
  --json            Output results as JSON to stdout
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph relate`

```text
Usage: dogsled entity-graph relate [options] [command]

Entity relationship plane commands

Options:
  -h, --help                            display help for command

Commands:
  init [options] <name>                 Scaffold an entity relationship spec
  validate [options] [relationship...]  Validate entity relationship specs
  compile [options] [relationship...]   Compile entity relationship SQL
  run [options] [relationship...]       Run entity relationship SQL
  review [options] <relationship>       Show relationship review queue rows or
                                        SQL
  inspect [options] <relationship>      Inspect a relationship edge
  help [command]                        display help for command
```

#### `dogsled entity-graph relate init`

```text
Usage: dogsled entity-graph relate init [options] <name>

Scaffold an entity relationship spec

Arguments:
  name        Relationship name

Options:
  --json      Output results as JSON
  -h, --help  display help for command
```

#### `dogsled entity-graph relate validate`

```text
Usage: dogsled entity-graph relate validate [options] [relationship...]

Validate entity relationship specs

Arguments:
  relationship      Relationship names to validate (default: all)

Options:
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph relate compile`

```text
Usage: dogsled entity-graph relate compile [options] [relationship...]

Compile entity relationship SQL

Arguments:
  relationship        Relationship names to compile (default: all)

Options:
  -o, --output <dir>  Write SQL files to a directory
  --json              Output results as JSON
  --schema <name>     Target schema name
  --dialect <name>    Compiler target (choices: "snowflake", "bigquery",
                      "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                      "pgvector", "redshift")
  -h, --help          display help for command
```

#### `dogsled entity-graph relate run`

```text
Usage: dogsled entity-graph relate run [options] [relationship...]

Run entity relationship SQL

Arguments:
  relationship      Relationship names to run (default: all)

Options:
  --runner <path>   Path to SQL runner module
  --dry-run         Show the execution plan without executing
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph relate review`

```text
Usage: dogsled entity-graph relate review [options] <relationship>

Show relationship review queue rows or SQL

Arguments:
  relationship      Relationship name

Options:
  --runner <path>   Path to SQL runner module with query(sql)
  --json            Output results as JSON
  --schema <name>   Target schema name
  --limit <n>       Maximum rows to return (default: 1000)
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph relate inspect`

```text
Usage: dogsled entity-graph relate inspect [options] <relationship>

Inspect a relationship edge

Arguments:
  relationship      Relationship name

Options:
  --edge-id <id>    Edge ID
  --runner <path>   Path to SQL runner module with query(sql)
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph object`

```text
Usage: dogsled entity-graph object [options] [command]

Entity object registry commands

Options:
  -h, --help                      display help for command

Commands:
  init [options] <name>           Scaffold an object spec
  validate [options] [object...]  Validate object specs
  compile [options] [object...]   Compile object registry SQL
  help [command]                  display help for command
```

#### `dogsled entity-graph object init`

```text
Usage: dogsled entity-graph object init [options] <name>

Scaffold an object spec

Arguments:
  name        Object name

Options:
  --json      Output results as JSON
  -h, --help  display help for command
```

#### `dogsled entity-graph object validate`

```text
Usage: dogsled entity-graph object validate [options] [object...]

Validate object specs

Arguments:
  object            Object names to validate (default: all)

Options:
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph object compile`

```text
Usage: dogsled entity-graph object compile [options] [object...]

Compile object registry SQL

Arguments:
  object              Object names to compile (default: all)

Options:
  -o, --output <dir>  Write SQL files to a directory
  --json              Output results as JSON
  --schema <name>     Target schema name
  --dialect <name>    Compiler target (choices: "snowflake", "bigquery",
                      "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                      "pgvector", "redshift")
  -h, --help          display help for command
```

#### `dogsled entity-graph explain`

```text
Usage: dogsled entity-graph explain [options] [command]

Explain entity graph pairs, clusters, edges, or entities

Options:
  --subject <subject>       pair | cluster | edge | entity
  --id <id>                 Subject identifier
  --format <format>         json | yaml | markdown (default: "json")
  --json                    Output results as JSON
  --yaml                    Output results as YAML
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph contract schema
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command

Commands:
  pair [options] <pair-id>  Explain a resolved pair by pair ID
```

#### `dogsled entity-graph explain pair`

```text
Usage: dogsled entity-graph explain pair [options] <pair-id>

Explain a resolved pair by pair ID

Arguments:
  pair-id                   Pair ID to explain

Options:
  --format <format>         json | yaml | markdown (default: "yaml")
  --json                    Output results as JSON
  --yaml                    Output results as YAML
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph contract schema
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command
```

#### `dogsled entity-graph forget`

```text
Usage: dogsled entity-graph forget [options]

Forget source records from entity graph surfaces. On Snowflake PII schemas, keep
DATA_RETENTION_TIME_IN_DAYS <= 30 and rerun --replay after restores.

Options:
  --entity <name>     Resolution entity name
  --source-ref <ref>  Source ref for a record to forget (default: [])
  --pk <json>         Primary-key JSON object for the preceding --source-ref
                      (default: [])
  --input <path>      CSV/JSON/YAML request file, or "-" for stdin
  --reason <text>     PII-free erasure reason
  --dry-run           Show the execution plan without executing
  --replay            Re-execute deletions for all existing tombstones
  --runner <path>     Path to SQL runner module with run(sql)
  --json              Output results as JSON
  --yaml              Output results as YAML
  --verbose           Verbose output
  --quiet             Suppress non-error output
  --schema <name>     Target schema name
  --dialect <name>    Compiler target (choices: "snowflake", "bigquery",
                      "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                      "pgvector", "redshift")
  -h, --help          display help for command
```

#### `dogsled entity-graph get`

```text
Usage: dogsled entity-graph get [options]

Read a golden entity by entity ID

Options:
  --entity <name>       Entity name
  --id <entity_id>      Entity ID
  --integration <name>  Integration handle to use
  --dialect <name>      Compiler target (choices: "snowflake", "bigquery",
                        "postgres", "databricks", "mysql", "duckdb",
                        "clickhouse", "pgvector", "redshift")
  --schema <schema>     Target schema override
  --runner <path>       SQL runner module with run/query
  --secrets <path>      Secrets file for integration-backed runners
  --format <format>     Output format: text, json, yaml
  --json                Emit JSON output
  --yaml                Emit YAML output
  --verbose             Enable verbose output
  --quiet               Suppress non-error output
  -h, --help            display help for command
```

#### `dogsled entity-graph lineage`

```text
Usage: dogsled entity-graph lineage [options] [command]

Column-level lineage: compile provenance and query attribute origins

Options:
  --entity <name>           Entity type name to query lineage for
  --attribute <attr>        Profile attribute name to query
  --entity-id <id>          Filter results to a specific entity instance
                            (optional)
  --format <format>         Output format: json | table | markdown (default:
                            "json")
  --json                    Output results as JSON
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph contract schema
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command

Commands:
  compile [options]         Compile and persist column-level lineage for all
                            entity types
```

#### `dogsled entity-graph lineage compile`

```text
Usage: dogsled entity-graph lineage compile [options]

Compile and persist column-level lineage for all entity types

Options:
  --spec-dir <path>         Path to entity graph spec directory
  --dry-run                 Show the execution plan without executing
  --json                    Output results as JSON
  --runner <path>           Path to SQL runner module with run(sql)
  --contract-schema <name>  Entity graph contract schema
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command
```

#### `dogsled entity-graph match`

```text
Usage: dogsled entity-graph match [options]

Lookup, assign, or stage records against an entity graph

Options:
  --entity <name>       Entity name
  --input <path>        JSON record to match
  --batch <path>        JSONL records to match
  --mode <mode>         lookup, assign, or stage (default: "lookup")
  --integration <name>  Integration handle to use
  --dialect <name>      Compiler target (choices: "snowflake", "bigquery",
                        "postgres", "databricks", "mysql", "duckdb",
                        "clickhouse", "pgvector", "redshift")
  --schema <schema>     Target schema override
  --runner <path>       SQL runner module with run/query
  --secrets <path>      Secrets file for integration-backed runners
  --format <format>     Output format: text, json, yaml
  --json                Emit JSON output
  --yaml                Emit YAML output
  --verbose             Enable verbose output
  --quiet               Suppress non-error output
  -h, --help            display help for command
```

#### `dogsled entity-graph mentions`

```text
Usage: dogsled entity-graph mentions [options] [command]

Document mention extraction and review workflows

Options:
  -h, --help                  display help for command

Commands:
  review                      Review queue workflows for __document_mentions
                              rows
  extract [options] <entity>  Extract document mentions into __document_mentions
  inspect [options]           Inspect document mentions, source chunks, and
                              same-chunk relationship evidence
  help [command]              display help for command
```

#### `dogsled entity-graph mentions review`

```text
Usage: dogsled entity-graph mentions review [options] [command]

Review queue workflows for __document_mentions rows

Options:
  -h, --help        display help for command

Commands:
  export [options]  Export __document_mentions review queue rows in the
                    model-review envelope
  help [command]    display help for command
```

#### `dogsled entity-graph mentions review export`

```text
Usage: dogsled entity-graph mentions review export [options]

Export __document_mentions review queue rows in the model-review envelope

Options:
  --runner <path>  Path to SQL runner module with query(sql)
  --table <name>   Fully qualified mentions table
  --schema <name>  Schema containing __document_mentions
  --all            Include all non-superseded mentions (default: false)
  --limit <n>      Maximum number of rows to return
  --csv            CSV output (default; envelope-parity with `model review
                   export`) (default: false)
  --json           Machine-readable JSON output (default: false)
  --yaml           Machine-readable YAML output (default: false)
  --verbose        Verbose logging (default: false)
  --quiet          Suppress non-error output (default: false)
  -h, --help       display help for command
```

#### `dogsled entity-graph mentions extract`

```text
Usage: dogsled entity-graph mentions extract [options] <entity>

Extract document mentions into __document_mentions

Arguments:
  entity                  Entity name

Options:
  --runner <path>         Path to SQL runner module
  --integration <handle>  Integration handle for project resolution
  --spec-dir <path>       Legacy entity graph spec directory
  --schema <name>         Schema containing entity graph tables
  --fallback <mode>       Fallback extraction mode when LLM is unavailable
                          (compromise|none)
  --concurrency <n>       Maximum concurrent LLM calls
  --dry-run               Validate specs and print the extraction plan without
                          executing (default: false)
  --json                  Machine-readable JSON output (default: false)
  --yaml                  Machine-readable YAML output (default: false)
  --verbose               Verbose logging (default: false)
  --quiet                 Suppress non-error output (default: false)
  -h, --help              display help for command
```

#### `dogsled entity-graph mentions inspect`

```text
Usage: dogsled entity-graph mentions inspect [options]

Inspect document mentions, source chunks, and same-chunk relationship evidence

Options:
  --runner <path>               Path to SQL runner module
  --schema <name>               Schema containing entity graph tables
  --chunk-id <id>               Inspect a specific chunk
  --mention-id <id>             Inspect a specific mention
  --entity-type <type>          Filter mentions by entity type
  --resolution-method <method>  Filter mentions by resolution method
  --limit <n>                   Maximum mention rows to inspect
  --include-chunk               Include full chunk text in machine-readable
                                output (default: false)
  --json                        Machine-readable JSON output (default: false)
  --yaml                        Machine-readable YAML output (default: false)
  --quiet                       Suppress non-error output (default: false)
  -h, --help                    display help for command
```

#### `dogsled entity-graph pii`

```text
Usage: dogsled entity-graph pii [options] [command]

PII detection and policy suggestion commands

Options:
  -h, --help      display help for command

Commands:
  scan [options]  Sample entity graph inputs and suggest PII annotations
  help [command]  display help for command
```

#### `dogsled entity-graph pii scan`

```text
Usage: dogsled entity-graph pii scan [options]

Sample entity graph inputs and suggest PII annotations

Options:
  --entity <name>         Entity name to scan
  --backend <backend>     PII detector backend (choices: "llm", "local",
                          "regex")
  --local-endpoint <url>  Local detector POST /detect endpoint
  --sample-size <n>       Rows to sample per field
  --runner <path>         Path to SQL runner module with query(sql)
  --apply                 Apply suggested Model Spec pii: true source-column
                          patches
  --format <format>       Output format: text | json | yaml
  --json                  Emit output as JSON
  --yaml                  Emit output as YAML
  --verbose               Enable verbose output
  --quiet                 Suppress non-error output
  --schema <name>         Target schema name
  --integration <handle>  Integration handle to resolve warehouse runner
  --dialect <name>        SQL dialect when no integration is configured
  -h, --help              display help for command
```

#### `dogsled entity-graph policy`

```text
Usage: dogsled entity-graph policy [options] [command]

Entity graph policy management

Options:
  -h, --help          display help for command

Commands:
  validate [options]  Validate policy spec files in the spec directory
  show [options]      Show effective policy configuration
  eval [options]      Evaluate policy gates for a given entity or decision
                      source
  help [command]      display help for command
```

#### `dogsled entity-graph policy validate`

```text
Usage: dogsled entity-graph policy validate [options]

Validate policy spec files in the spec directory

Options:
  --spec-dir <path>  Spec directory containing *.policy.yml files
  --json             Emit output as JSON
  --verbose          Enable verbose output
  --quiet            Suppress non-error output
  -h, --help         display help for command
```

#### `dogsled entity-graph policy show`

```text
Usage: dogsled entity-graph policy show [options]

Show effective policy configuration

Options:
  --spec-dir <path>  Spec directory containing *.policy.yml files
  --json             Emit output as JSON
  --verbose          Enable verbose output
  --quiet            Suppress non-error output
  -h, --help         display help for command
```

#### `dogsled entity-graph policy eval`

```text
Usage: dogsled entity-graph policy eval [options]

Evaluate policy gates for a given entity or decision source

Options:
  --entity-id <id>            Entity ID to evaluate trust gate for
  --trust-score <score>       Entity trust score (0-1)
  --decision-source <source>  Decision source to check approval gate for
                              (choices: "human", "agent", "system")
  --policy-file <path>        Explicit path to a policy YAML file
  --spec-dir <path>           Spec directory containing *.policy.yml files
  --json                      Emit output as JSON
  --verbose                   Enable verbose output
  --quiet                     Suppress non-error output
  -h, --help                  display help for command
```

#### `dogsled entity-graph relationships`

```text
Usage: dogsled entity-graph relationships [options] [command]

Relationship extraction, review, and compaction workflows

Options:
  -h, --help                  display help for command

Commands:
  review                      Review queue workflows for
                              __entity_relationship_evidence rows
  extract [options] <entity>  Extract document-derived relationships into
                              __entity_relationship_evidence
  compact [options]           Compact __entity_relationship_evidence into
                              __entity_relationship
  help [command]              display help for command
```

#### `dogsled entity-graph relationships review`

```text
Usage: dogsled entity-graph relationships review [options] [command]

Review queue workflows for __entity_relationship_evidence rows

Options:
  -h, --help              display help for command

Commands:
  export [options]        Export __entity_relationship_evidence review queue
                          rows
  apply [options] <file>  Apply relationship review decisions into
                          __entity_relationship_decisions
  help [command]          display help for command
```

#### `dogsled entity-graph relationships review export`

```text
Usage: dogsled entity-graph relationships review export [options]

Export __entity_relationship_evidence review queue rows

Options:
  --runner <path>  Path to SQL runner module with query(sql)
  --table <name>   Fully qualified relationship evidence table
  --schema <name>  Schema containing __entity_relationship_evidence
  --all            Include all relationship evidence rows (default: false)
  --limit <n>      Maximum number of rows to return
  --csv            CSV output (default) (default: false)
  --json           Machine-readable JSON output (default: false)
  --yaml           Machine-readable YAML output (default: false)
  --verbose        Verbose logging (default: false)
  --quiet          Suppress non-error output (default: false)
  -h, --help       display help for command
```

#### `dogsled entity-graph relationships review apply`

```text
Usage: dogsled entity-graph relationships review apply [options] <file>

Apply relationship review decisions into __entity_relationship_decisions

Arguments:
  file             YAML/JSON decision file containing rows

Options:
  --runner <path>  Path to SQL runner module with query(sql, params)
  --table <name>   Fully qualified relationship decisions table
  --schema <name>  Schema containing __entity_relationship_decisions
  --json           Machine-readable JSON output (default: false)
  --yaml           Machine-readable YAML output (default: false)
  -h, --help       display help for command
```

#### `dogsled entity-graph relationships extract`

```text
Usage: dogsled entity-graph relationships extract [options] <entity>

Extract document-derived relationships into __entity_relationship_evidence

Arguments:
  entity                  Entity name

Options:
  --runner <path>         Path to SQL runner module
  --integration <handle>  Integration handle for project resolution
  --spec-dir <path>       Legacy entity graph spec directory
  --schema <name>         Schema containing entity graph tables
  --fallback <mode>       Fallback extraction mode when LLM is unavailable
                          (compromise|none)
  --concurrency <n>       Maximum concurrent LLM calls
  --dry-run               Validate specs and print the extraction plan without
                          executing (default: false)
  --json                  Machine-readable JSON output (default: false)
  --yaml                  Machine-readable YAML output (default: false)
  --verbose               Verbose logging (default: false)
  --quiet                 Suppress non-error output (default: false)
  -h, --help              display help for command
```

#### `dogsled entity-graph relationships compact`

```text
Usage: dogsled entity-graph relationships compact [options]

Compact __entity_relationship_evidence into __entity_relationship

Options:
  --runner <path>           Path to SQL runner module with run(sql)
  --schema <name>           Schema containing relationship tables
  --evidence-table <name>   Fully qualified evidence table
  --decisions-table <name>  Fully qualified decisions table
  --target-table <name>     Fully qualified compacted target table
  --dialect <dialect>       SQL dialect for replacement DDL (default: "duckdb")
  --cwd <path>              Project root for ontology discovery
  --integration <handle>    Integration handle for project resolution
  --dry-run                 Emit SQL without executing it (default: false)
  --json                    Machine-readable JSON output (default: false)
  --yaml                    Machine-readable YAML output (default: false)
  --verbose                 Verbose logging (default: false)
  --quiet                   Suppress non-error output (default: false)
  -h, --help                display help for command
```

#### `dogsled entity-graph resolve`

```text
Usage: dogsled entity-graph resolve [options] [command]

Entity resolution pipeline commands

Options:
  -h, --help                      display help for command

Commands:
  init <entity>                   Scaffold a new resolution spec
  validate [options] [entity...]  Validate resolution specs for correctness
  compile [options] [entity...]   Generate resolution SQL to stdout or files
  run [options] [entity...]       Run resolution pipeline through threshold
                                  routing
  cluster [options] [entity...]   Run clustering on reviewed pairs
  review [options] [entity...]    Run the agent review step over unreviewed
                                  review-queue pairs
  profile [options] [entity...]   Build entity profiles, trust scores, and
                                  activation projections
  report [options] [entity...]    Resolution reports
  status [options] [entity...]    Show row counts for Entity Graph runtime
                                  tables
  estimate [options] [entity...]  Estimate pair volumes across threshold bands
  inspect                         Inspect pairs and clusters
  help [command]                  display help for command
```

#### `dogsled entity-graph resolve init`

```text
Usage: dogsled entity-graph resolve init [options] <entity>

Scaffold a new resolution spec

Arguments:
  entity      Entity name

Options:
  -h, --help  display help for command
```

#### `dogsled entity-graph resolve validate`

```text
Usage: dogsled entity-graph resolve validate [options] [entity...]

Validate resolution specs for correctness

Arguments:
  entity                  Entity names to validate (default: all)

Options:
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON to stdout
  --yaml                  Output results as YAML to stdout
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve compile`

```text
Usage: dogsled entity-graph resolve compile [options] [entity...]

Generate resolution SQL to stdout or files

Arguments:
  entity                  Entity names to compile (default: all)

Options:
  -o, --output <dir>      Write SQL files to directory
  --governance            Emit governance artifacts for masked golden views
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON to stdout
  --yaml                  Output results as YAML to stdout
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve run`

```text
Usage: dogsled entity-graph resolve run [options] [entity...]

Run resolution pipeline through threshold routing

Arguments:
  entity                  Entity names to run (default: all)

Options:
  --runner <path>         Path to SQL runner module
  --dry-run               Show the execution plan without executing
  --incremental           Process only rows newer than the warehouse
                          resolve_state baseline
  --mode <mode>           Run mode (choices: "staged", "direct")
  --with-survivorship     Require and run colocated survivorship after profile
  --without-survivorship  Skip colocated survivorship even when present
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON to stdout
  --yaml                  Output results as YAML to stdout
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve cluster`

```text
Usage: dogsled entity-graph resolve cluster [options] [entity...]

Run clustering on reviewed pairs

Arguments:
  entity                  Entity names to cluster (default: all)

Options:
  --runner <path>         Path to SQL runner module
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON to stdout
  --yaml                  Output results as YAML to stdout
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve review`

```text
Usage: dogsled entity-graph resolve review [options] [entity...]

Run the agent review step over unreviewed review-queue pairs

Arguments:
  entity                  Entity names to review (default: all)

Options:
  --runner <path>         Path to SQL runner module with query(sql)
  --secrets <path>        Path to secrets file for integration-backed execution
  --dry-run               Run the judge but return the decision bundle without
                          applying
  --max-pairs <count>     Cap the number of pairs reviewed (overrides
                          agent_policy.max_pairs_per_run)
  --yes                   Confirm the write when
                          agent_policy.confirm_before_write is set
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON to stdout
  --yaml                  Output results as YAML to stdout
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve profile`

```text
Usage: dogsled entity-graph resolve profile [options] [entity...]

Build entity profiles, trust scores, and activation projections

Arguments:
  entity                  Entity names to profile (default: all)

Options:
  --runner <path>         Path to SQL runner module
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON to stdout
  --yaml                  Output results as YAML to stdout
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve report`

```text
Usage: dogsled entity-graph resolve report [options] [command] [entity...]

Resolution reports

Arguments:
  entity              Entity names to report on (default: all)

Options:
  --json              Output as JSON
  --schema <name>     Target schema name
  --dialect <name>    Compiler target (choices: "snowflake", "bigquery",
                      "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                      "pgvector", "redshift")
  -h, --help          display help for command

Commands:
  overview [options]  Warehouse-truth overview metrics for one entity
```

#### `dogsled entity-graph resolve report overview`

```text
Usage: dogsled entity-graph resolve report overview [options]

Warehouse-truth overview metrics for one entity

Options:
  --entity <name>    Entity name to report on
  --runner <path>    Path to SQL runner module with query(sql)
  --format <format>  Output format: table, json, or markdown (default: "table")
  --json             Output as JSON
  --schema <name>    Target schema name
  --dialect <name>   Compiler target (choices: "snowflake", "bigquery",
                     "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                     "pgvector", "redshift")
  -h, --help         display help for command
```

#### `dogsled entity-graph resolve status`

```text
Usage: dogsled entity-graph resolve status [options] [entity...]

Show row counts for Entity Graph runtime tables

Arguments:
  entity                  Entity names to inspect (default: all)

Options:
  --runner <path>         Path to SQL runner module with query(sql)
  --secrets <path>        Path to secrets file for integration-backed queries
  --format <format>       Output format: text | json | yaml
  --json                  Output as JSON
  --yaml                  Output as YAML
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve estimate`

```text
Usage: dogsled entity-graph resolve estimate [options] [entity...]

Estimate pair volumes across threshold bands

Arguments:
  entity                     Entity names to inspect (default: all)

Options:
  --runner <path>            Path to SQL runner module with query(sql)
  --secrets <path>           Path to secrets file for integration-backed queries
  --include-semantic-triage  Include semantic triage embedding cost estimates
  --incremental              Estimate delta rows/pairs from resolve_state
                             watermarks
  --format <format>          Output format: text | json | yaml
  --json                     Output as JSON
  --yaml                     Output as YAML
  --schema <name>            Target schema name
  --integration <handle>     Active integration handle (the name of a type:
                             integration file; required when more than one
                             integration is defined)
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph resolve inspect`

```text
Usage: dogsled entity-graph resolve inspect [options] [command]

Inspect pairs and clusters

Options:
  -h, --help         display help for command

Commands:
  pair [options]     Inspect a single pair
  cluster [options]  Inspect a single cluster
  help [command]     display help for command
```

#### `dogsled entity-graph resolve inspect pair`

```text
Usage: dogsled entity-graph resolve inspect pair [options]

Inspect a single pair

Options:
  --entity <name>         Entity name to inspect
  --pair-id <value>       Pair ID to inspect
  --runner <path>         Path to SQL runner module with query(sql)
  --secrets <path>        Path to secrets file for integration-backed queries
  --format <format>       Output format: text | json | yaml
  --json                  Output as JSON
  --yaml                  Output as YAML
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph resolve inspect cluster`

```text
Usage: dogsled entity-graph resolve inspect cluster [options]

Inspect a single cluster

Options:
  --entity <name>       Entity name to inspect
  --entity-id <value>   Stable entity ID to inspect
  --cluster-id <value>  Cluster ID to inspect (alias for --entity-id)
  --runner <path>       Path to SQL runner module with query(sql)
  --json                Output as JSON
  --schema <name>       Target schema name
  --dialect <name>      Compiler target (choices: "snowflake", "bigquery",
                        "postgres", "databricks", "mysql", "duckdb",
                        "clickhouse", "pgvector", "redshift")
  -h, --help            display help for command
```

#### `dogsled entity-graph review`

```text
Usage: dogsled entity-graph review [options] [command]

Review export/import for entity resolution

Options:
  -h, --help                    display help for command

Commands:
  export [options] <entity...>  Export review queue for human review
  apply [options]               Import review decisions from CSV/JSON/YAML or
                                entity_graph_decision_bundle.v1
  list [options] <entity...>    List pending or historical review pairs
  show [options]                Inspect a single review pair
  decide [options]              Record a single review decision
  unmerge [options]             Split records out of an existing cluster
  feedback [options]            Interactively annotate agent or human review
                                decisions with human feedback
  help [command]                display help for command
```

#### `dogsled entity-graph review export`

```text
Usage: dogsled entity-graph review export [options] <entity...>

Export review queue for human review

Arguments:
  entity             Entity names to export review queue for

Options:
  --format <format>  Output format: csv, json, or yaml (default: "csv")
  --output <path>    Write to file instead of stdout
  --template         Include editable decision columns in CSV/JSON output
  --all              Include already-decided pairs instead of only pending pairs
  --limit <n>        Maximum number of rows to return
  --json             Output results as JSON to stdout
  --runner <path>    Path to SQL runner module with optional query() export
  --schema <name>    Target schema name
  --dialect <name>   Compiler target (choices: "snowflake", "bigquery",
                     "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                     "pgvector", "redshift")
  -h, --help         display help for command
```

#### `dogsled entity-graph review apply`

```text
Usage: dogsled entity-graph review apply [options]

Import review decisions from CSV/JSON/YAML or entity_graph_decision_bundle.v1

Options:
  --input <path>             Path to decisions file, or "-" to read stdin
  --entity <name>            Entity name for the resolution
  --batch-id <value>         Stable decision batch identifier
  --decision-source <value>  Decision source label (defaults to the bundle
                             value, otherwise human)
  --policy-file <path>       Explicit path to a policy YAML file
  --spec-dir <path>          Directory to discover *.policy.yml files
  --materialize <mode>       Materialize applied merge decisions into
                             __crosswalks/__golden immediately: none |
                             incremental (default: "none")
  --json                     Output results as JSON to stdout
  --yaml                     Output results as YAML to stdout
  --runner <path>            Path to SQL runner module
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph review list`

```text
Usage: dogsled entity-graph review list [options] <entity...>

List pending or historical review pairs

Arguments:
  entity                    Entity names to inspect

Options:
  --all                     Include already-decided pairs instead of only
                            pending pairs
  --limit <n>               Maximum number of rows to return
  --threshold-band <value>  Filter to one threshold band (choices: "review",
                            "deterministic_review")
  --json                    Output results as JSON to stdout
  --runner <path>           Path to SQL runner module with query(sql)
  --schema <name>           Target schema name
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command
```

#### `dogsled entity-graph review show`

```text
Usage: dogsled entity-graph review show [options]

Inspect a single review pair

Options:
  --entity <name>    Entity name for the resolution
  --pair-id <value>  Pair ID to inspect
  --json             Output results as JSON to stdout
  --runner <path>    Path to SQL runner module with query(sql)
  --schema <name>    Target schema name
  --dialect <name>   Compiler target (choices: "snowflake", "bigquery",
                     "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                     "pgvector", "redshift")
  -h, --help         display help for command
```

#### `dogsled entity-graph review decide`

```text
Usage: dogsled entity-graph review decide [options]

Record a single review decision

Options:
  --entity <name>            Entity name for the resolution
  --pair-id <value>          Pair ID to decide
  --decision <value>         Decision: merge, not_match, or defer (choices:
                             "merge", "not_match", "defer")
  --reviewer <value>         Reviewer or agent name (default: "human")
  --reason <value>           Optional reason
  --batch-id <value>         Stable decision batch identifier
  --decision-source <value>  Decision source label (default: "human")
  --json                     Output results as JSON to stdout
  --runner <path>            Path to SQL runner module
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph review unmerge`

```text
Usage: dogsled entity-graph review unmerge [options]

Split records out of an existing cluster

Options:
  --entity <name>       Entity name for the resolution
  --cluster-id <value>  Cluster ID to split
  --keep <record_ids>   Comma-separated record IDs to keep together
  --reason <text>       Reason for the unmerge
  --dry-run             Show SQL without executing
  --json                Output results as JSON to stdout
  --runner <path>       Path to SQL runner module
  --schema <name>       Target schema name
  --dialect <name>      Compiler target (choices: "snowflake", "bigquery",
                        "postgres", "databricks", "mysql", "duckdb",
                        "clickhouse", "pgvector", "redshift")
  -h, --help            display help for command
```

#### `dogsled entity-graph review feedback`

```text
Usage: dogsled entity-graph review feedback [options]

Interactively annotate agent or human review decisions with human feedback

Options:
  --entity <name>            Entity name for the resolution
  --decision-source <value>  Filter decisions by source prefix (choices:
                             "agent", "human")
  --limit <n>                Maximum number of decisions to review
  --json                     Output final session results as JSON to stdout
  --runner <path>            Path to SQL runner module with run(sql) and
                             query(sql)
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph serve`

```text
Usage: dogsled entity-graph serve [options]

Serve the entity graph HTTP data access API

Options:
  --port <port>         Port to listen on
  --host <host>         Host to bind (defaults to 127.0.0.1)
  --runner <path>       SQL runner module with run/query
  --integration <name>  Integration handle to use
  --dialect <dialect>   SQL dialect when no integration is configured
  --schema <schema>     Target schema override
  --secrets <path>      Secrets file for integration-backed runners
  --allow-remote        Allow non-loopback binds with env double-gate (default:
                        false)
  --allow-writes        Allow POST /match modes assign and stage (default:
                        false)
  --json                Emit startup metadata as JSON
  --yaml                Emit startup metadata as YAML
  --verbose             Enable verbose output
  --quiet               Suppress non-essential output
  -h, --help            display help for command
```

#### `dogsled entity-graph status`

```text
Usage: dogsled entity-graph status [options]

Show row counts for entity_graph contract surfaces

Options:
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph contract schema (default:
                            "entity_graph")
  --entity <name>           Include entity-scoped contract surfaces such as
                            __forgotten_records
  --json                    Output results as JSON
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  -h, --help                display help for command
```

#### `dogsled entity-graph survivorship`

```text
Usage: dogsled entity-graph survivorship [options] [command]

Golden record survivorship commands

Options:
  -h, --help                    display help for command

Commands:
  init <entity>                 Scaffold a new survivorship spec
  validate [options] [name...]
  compile [options] [name...]
  run [options] [name...]
  inspect [options] <name>
  help [command]                display help for command
```

#### `dogsled entity-graph survivorship init`

```text
Usage: dogsled entity-graph survivorship init [options] <entity>

Scaffold a new survivorship spec

Arguments:
  entity      Entity name

Options:
  -h, --help  display help for command
```

#### `dogsled entity-graph survivorship validate`

```text
Usage: dogsled entity-graph survivorship validate [options] [name...]

Arguments:
  name              Survivorship spec names (default: all)

Options:
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph survivorship compile`

```text
Usage: dogsled entity-graph survivorship compile [options] [name...]

Arguments:
  name                Survivorship spec names (default: all)

Options:
  -o, --output <dir>  Write SQL files to directory
  --json              Output results as JSON
  --schema <name>     Target schema name
  --dialect <name>    Compiler target (choices: "snowflake", "bigquery",
                      "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                      "pgvector", "redshift")
  -h, --help          display help for command
```

#### `dogsled entity-graph survivorship run`

```text
Usage: dogsled entity-graph survivorship run [options] [name...]

Arguments:
  name              Survivorship spec names (default: all)

Options:
  --runner <path>   Path to SQL runner module
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph survivorship inspect`

```text
Usage: dogsled entity-graph survivorship inspect [options] <name>

Arguments:
  name                  Survivorship spec name or entity

Options:
  --cluster-id <value>  Filter to a specific cluster
  --runner <path>       Path to SQL runner module with query(sql)
  --json                Output results as JSON
  --schema <name>       Target schema name
  --dialect <name>      Compiler target (choices: "snowflake", "bigquery",
                        "postgres", "databricks", "mysql", "duckdb",
                        "clickhouse", "pgvector", "redshift")
  -h, --help            display help for command
```

#### `dogsled entity-graph truthset`

```text
Usage: dogsled entity-graph truthset [options] [command]

Truthset scoring and threshold tuning

Options:
  -h, --help                    display help for command

Commands:
  init <entity>                 Scaffold a new truthset spec and CSV
  validate [options] [name...]
  score [options] [name...]
  tune [options] [name...]
  train [options] [name...]
  help [command]                display help for command
```

#### `dogsled entity-graph truthset init`

```text
Usage: dogsled entity-graph truthset init [options] <entity>

Scaffold a new truthset spec and CSV

Arguments:
  entity      Entity name

Options:
  -h, --help  display help for command
```

#### `dogsled entity-graph truthset validate`

```text
Usage: dogsled entity-graph truthset validate [options] [name...]

Arguments:
  name              Truthset spec names (default: all)

Options:
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph truthset score`

```text
Usage: dogsled entity-graph truthset score [options] [name...]

Arguments:
  name                       Truthset spec names (default: all)

Options:
  --runner <path>            Path to SQL runner module with query(sql)
  --include-semantic-triage  Report semantic triage promotion metrics
  --json                     Output results as JSON
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph truthset tune`

```text
Usage: dogsled entity-graph truthset tune [options] [name...]

Arguments:
  name                       Truthset spec names (default: all)

Options:
  --runner <path>            Path to SQL runner module with query(sql)
  --include-semantic-triage  Recommend semantic triage thresholds
  --json                     Output results as JSON
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph truthset train`

```text
Usage: dogsled entity-graph truthset train [options] [name...]

Arguments:
  name                        Truthset spec names (default: all)

Options:
  --runner <path>             Path to SQL runner module with query(sql)
  --entity <name>             Train only truthsets for this entity
  --holdout <fraction>        Holdout fraction for stratified validation
                              (default: "0.2")
  --u-sample-pairs <n>        Random cross-pairs used to estimate u (default:
                              "1000000")
  --deterministic-recall <r>  Estimated recall of strict deterministic
                              auto-merge anchors (default: "0.9")
  --u-floor <value>           Minimum u probability per level (caps max match
                              weight) (default: "0.001")
  --apply                     Write the trained scoring block back to the
                              resolution spec
  --json                      Output results as JSON
  --yaml                      Output results as YAML
  --schema <name>             Target schema name
  --dialect <name>            Compiler target (choices: "snowflake", "bigquery",
                              "postgres", "databricks", "mysql", "duckdb",
                              "clickhouse", "pgvector", "redshift")
  -h, --help                  display help for command
```

#### `dogsled entity-graph agent`

```text
Usage: dogsled entity-graph agent [options] [command]

Bounded one-shot agent tasks for OSS Entity Graph workflows

Options:
  -h, --help                                  display help for command

Commands:
  triage [options] [entity...]
  review-batch [options]
  survivorship-refresh [options] [entity...]
  truthset-regress [options] [entity...]
  onboard-discover [options]
  onboard-generate [options]
  onboard-verify [options]
  init-profile [options] <name>
  help [command]                              display help for command
```

#### `dogsled entity-graph agent triage`

```text
Usage: dogsled entity-graph agent triage [options] [entity...]

Arguments:
  entity            Entity names to inspect (default: profile entity)

Options:
  --runner <path>   Path to SQL runner module with query(sql)
  --profile <path>  Path to agent task profile YAML
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph agent review-batch`

```text
Usage: dogsled entity-graph agent review-batch [options]

Options:
  --entity <name>            Entity name to review (defaults to profile entity)
  --runner <path>            Path to SQL runner module with run(sql) and
                             query(sql)
  --mode <value>             Review batch mode (choices: "propose", "apply")
  --limit <n>                Maximum pairs to include
  --decision-source <value>  Decision source label (default: "agent")
  --post-apply <value>       Post-apply actions (choices: "none", "cluster",
                             "cluster,survivorship")
  --output-bundle <path>     Write the proposal bundle to disk
  --profile <path>           Path to agent task profile YAML
  --json                     Output results as JSON
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

#### `dogsled entity-graph agent survivorship-refresh`

```text
Usage: dogsled entity-graph agent survivorship-refresh [options] [entity...]

Arguments:
  entity            Entity names to refresh (default: profile entity)

Options:
  --runner <path>   Path to SQL runner module with run(sql) and query(sql)
  --profile <path>  Path to agent task profile YAML
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph agent truthset-regress`

```text
Usage: dogsled entity-graph agent truthset-regress [options] [entity...]

Arguments:
  entity            Entity names to regress (default: profile entity)

Options:
  --runner <path>   Path to SQL runner module with query(sql)
  --profile <path>  Path to agent task profile YAML
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph agent onboard-discover`

```text
Usage: dogsled entity-graph agent onboard-discover [options]

Options:
  --connection <name>  Source connection name to inspect
  --entity <name>      Entity name to onboard (defaults to profile entity)
  --profile <path>     Path to agent task profile YAML
  --json               Output results as JSON
  --schema <name>      Target schema name
  --dialect <name>     Compiler target (choices: "snowflake", "bigquery",
                       "postgres", "databricks", "mysql", "duckdb",
                       "clickhouse", "pgvector", "redshift")
  -h, --help           display help for command
```

#### `dogsled entity-graph agent onboard-generate`

```text
Usage: dogsled entity-graph agent onboard-generate [options]

Options:
  --entity <name>   Entity name to generate (defaults to profile entity)
  --profile <path>  Path to agent task profile YAML
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph agent onboard-verify`

```text
Usage: dogsled entity-graph agent onboard-verify [options]

Options:
  --runner <path>   Path to SQL runner module with query(sql)
  --entity <name>   Entity name to verify (defaults to profile entity)
  --profile <path>  Path to agent task profile YAML
  --json            Output results as JSON
  --schema <name>   Target schema name
  --dialect <name>  Compiler target (choices: "snowflake", "bigquery",
                    "postgres", "databricks", "mysql", "duckdb", "clickhouse",
                    "pgvector", "redshift")
  -h, --help        display help for command
```

#### `dogsled entity-graph agent init-profile`

```text
Usage: dogsled entity-graph agent init-profile [options] <name>

Arguments:
  name                 Profile name (written to
                       <entityGraphDir>/agent/<name>.yml)

Options:
  --entity <name>      Entity name
  --operation <value>  Agent operation (choices: "triage", "review_batch",
                       "survivorship_refresh", "truthset_regress",
                       "onboard_discover", "onboard_generate",
                       "onboard_propose_cleaning", "onboard_verify")
  --mode <value>       Default profile mode (choices: "propose", "apply")
  --profile <path>     Unused for init-profile; kept for interface parity
  --json               Output results as JSON
  --schema <name>      Unused for init-profile; kept for interface parity
  --dialect <name>     Compiler target (choices: "snowflake", "bigquery",
                       "postgres", "databricks", "mysql", "duckdb",
                       "clickhouse", "pgvector", "redshift")
  -h, --help           display help for command
```

#### `dogsled entity-graph quickstart`

```text
Usage: dogsled entity-graph quickstart [options] [entity]

Inspect and bootstrap a local entity graph project

Arguments:
  entity                  Starter entity name when no resolution spec exists

Options:
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON
  --yaml                  Output results as YAML
  --verbose               Verbose logging
  --quiet                 Suppress non-error output
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph fixtures`

```text
Usage: dogsled entity-graph fixtures [options] [command]

List or copy entity graph fixtures

Options:
  -h, --help             display help for command

Commands:
  list [options]         List maintained entity graph fixtures
  copy [options] <name>  Copy a maintained entity graph fixture
  help [command]         display help for command
```

#### `dogsled entity-graph fixtures list`

```text
Usage: dogsled entity-graph fixtures list [options]

List maintained entity graph fixtures

Options:
  --format <format>  Output format: text | json | yaml
  --json             Output results as JSON
  --yaml             Output results as YAML
  --verbose          Enable verbose output
  --quiet            Suppress non-essential output
  -h, --help         display help for command
```

#### `dogsled entity-graph fixtures copy`

```text
Usage: dogsled entity-graph fixtures copy [options] <name>

Copy a maintained entity graph fixture

Arguments:
  name                Fixture name

Options:
  -o, --output <dir>  Destination directory under the current project
  --format <format>   Output format: text | json | yaml
  --json              Output results as JSON
  --yaml              Output results as YAML
  --verbose           Enable verbose output
  --quiet             Suppress non-essential output
  -h, --help          display help for command
```

#### `dogsled entity-graph scaffold`

```text
Usage: dogsled entity-graph scaffold [options] [command] <entity>

Create resolution, ontology, mention, and relationship starter specs

Arguments:
  entity                       Entity name

Options:
  --skip-resolution            Do not create a resolution spec
  --skip-ontology              Do not create a relationship ontology spec
  --skip-mentions              Do not create a mention extraction spec
  --skip-relationships         Do not create a relationship extraction spec
  --format <format>            Output format: text | json | yaml
  --json                       Output results as JSON
  --yaml                       Output results as YAML
  -h, --help                   display help for command

Commands:
  document [options] <entity>  Create an explicit document-resolution scaffold
                               for a document resource
```

#### `dogsled entity-graph scaffold document`

```text
Usage: dogsled entity-graph scaffold document [options] <entity>

Create an explicit document-resolution scaffold for a document resource

Arguments:
  entity                  Document entity name

Options:
  --integration <handle>  Integration handle that owns the resource
  --resource <name>       Document resource name
  --dry-run               Print proposed spec without writing it (default:
                          false)
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON
  --yaml                  Output results as YAML
  -h, --help              display help for command
```

#### `dogsled entity-graph diff`

```text
Usage: dogsled entity-graph diff [options] [entity...]

Show entity graph spec and compiled-output drift against a git ref

Arguments:
  entity                  Entity names to diff (default: all)

Options:
  --base <ref>            Git ref to compare against (default: "origin/main")
  --format <format>       Output format: text | json | yaml
  --json                  Output results as JSON
  --yaml                  Output results as YAML
  --verbose               Enable verbose output
  --quiet                 Suppress non-essential output
  --schema <name>         Target schema name
  --integration <handle>  Active integration handle (the name of a type:
                          integration file; required when more than one
                          integration is defined)
  --dialect <name>        Compiler target (choices: "snowflake", "bigquery",
                          "postgres", "databricks", "mysql", "duckdb",
                          "clickhouse", "pgvector", "redshift")
  -h, --help              display help for command
```

#### `dogsled entity-graph suggest`

```text
Usage: dogsled entity-graph suggest [options] [command]

Suggest entity graph tuning changes

Options:
  -h, --help                      display help for command

Commands:
  thresholds [options] [name...]  Suggest resolution thresholds from truthset
                                  labels
  help [command]                  display help for command
```

#### `dogsled entity-graph suggest thresholds`

```text
Usage: dogsled entity-graph suggest thresholds [options] [name...]

Suggest resolution thresholds from truthset labels

Arguments:
  name                       Truthset spec names (default: all)

Options:
  --runner <path>            Path to SQL runner module with query(sql)
  --include-semantic-triage  Recommend semantic triage thresholds
  --format <format>          Output format: text | json | yaml
  --json                     Output results as JSON
  --yaml                     Output results as YAML
  --schema <name>            Target schema name
  --dialect <name>           Compiler target (choices: "snowflake", "bigquery",
                             "postgres", "databricks", "mysql", "duckdb",
                             "clickhouse", "pgvector", "redshift")
  -h, --help                 display help for command
```

### `dogsled activate`

```text
Usage: dogsled activate [options] [command] [sync_name]

Dispatch entity projection records to external systems via action specs

Arguments:
  sync_name                     Sync name identifying this activation run

Options:
  --action <path>               Path to action YAML spec (required for dispatch)
  --integration <path>          Path to integration YAML spec
  --projection <fq_table>       Projection table to read from
  --entity <name>               Entity name (used with --schema to compute
                                projection)
  --schema <schema>             Schema where the projection table lives
  --runner <path>               Path to SQL runner module
  --dry-run                     Validate without making HTTP calls
  --limit <n>                   Max records to dispatch
  --policy-file <path>          Path to policy YAML spec
  --spec-dir <dir>              Directory to discover *.policy.yml files
  --contract-schema <name>      Entity graph audit schema
  --dialect <dialect>           SQL dialect
  --json                        Emit JSON summary
  --verbose                     Enable verbose output
  --quiet                       Suppress non-error output
  -h, --help                    display help for command

Commands:
  receipts [options] [args...]  Query activation dispatch/receipt events from
                                the audit log
  help [command]                display help for command
```

#### `dogsled activate receipts`

```text
Usage: dogsled entity-graph activate receipts [options]

Query activation dispatch/receipt events from the audit log

Options:
  --sync <name>             Filter by sync name
  --since <iso_timestamp>   Filter events on or after this timestamp
  --status <value>          Filter by activation status (choices: "succeeded",
                            "failed", "skipped")
  --limit <n>               Max rows to return
  --runner <path>           Path to SQL runner module with query(sql)
  --contract-schema <name>  Entity graph audit schema (default: "entity_graph")
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  --json                    Output as JSON
  --verbose                 Enable verbose output
  --quiet                   Suppress non-error output
  -h, --help                display help for command
```

### `dogsled sdk`

```text
Usage: dogsled sdk [options] [command]

Generate a typed SDK for the project entity graph

Options:
  -h, --help          display help for command

Commands:
  generate [options]  Generate a typed TypeScript SDK from the project entity
                      graph
  help [command]      display help for command
```

#### `dogsled sdk generate`

```text
Usage: dogsled sdk generate [options]

Generate a typed TypeScript SDK from the project entity graph

Options:
  --lang <lang>           SDK language: ts (Python emitter available as library)
                          (default: "ts")
  --out <dir>             Output directory (default: "./generated")
  --integration <handle>  Limit to one integration handle
  --ir-only               Emit IR validation result only; skip file writes
                          (default: false)
  --json                  Machine-readable JSON output (default: false)
  --yaml                  Machine-readable YAML output (default: false)
  --verbose               Verbose logging (default: false)
  --quiet                 Suppress non-error output (default: false)
  -h, --help              display help for command
```

### `dogsled integrations`

```text
Usage: dogsled integrations [options] [command]

Browse and scaffold from the integration library

Options:
  -h, --help                               display help for command

Commands:
  list [options]                           List all known integrations
  show [options] <integration> [resource]  Show integration details or a specific resource spec
  init [options] <integration>             Scaffold project from a library integration
  help [command]                           display help for command
```

#### `dogsled integrations list`

```text
Usage: dogsled integrations list [options]

List all known integrations

Options:
  --category <category>  Filter by category
  --type <type>          Filter by type: api, mcp, db, or all (default: "all")
  --json                 Output as JSON
  -h, --help             display help for command
```

#### `dogsled integrations show`

```text
Usage: dogsled integrations show [options] <integration> [resource]

Show integration details or a specific resource spec

Options:
  --json      Output as JSON
  --yaml      Output as YAML
  -h, --help  display help for command
```

#### `dogsled integrations init`

```text
Usage: dogsled integrations init [options] <integration>

Scaffold project from a library integration

Options:
  --resources <names>  Comma-separated resource names to include
  --directory <dir>    Target directory (default: ".")
  -h, --help           display help for command
```

### `dogsled mcp`

```text
Usage: dogsled mcp [options] [command]

MCP extractor commands

Options:
  -v, --verbose               Verbose output
  -q, --quiet                 Suppress non-error output
  --log-format <format>       Control log format: json or pretty
  -h, --help                  display help for command

Commands:
  discover [args...]          Scaffold or extend a Source from an MCP server
  list-builders [args...]     List MCP query filter builders
  list-tools [args...]        List tools exposed by an MCP transport
  verify-redaction [args...]  Verify MCP dry-run redaction
  serve [options]             Serve Dogsled MCP tools over stdio
  help [command]              display help for command
```

#### `dogsled mcp discover`

```text
Usage: dogsled extract mcp discover [options] <integration>

Discover MCP tools and optionally write resource scaffolds

Arguments:
  integration          Integration name

Options:
  --transport-id <id>  MCP transport id to use for multi-transport sources
  --write              Write safe resource scaffold files
  --overwrite          Overwrite existing scaffold files
  --no-dry-run         Do not call tools without outputSchema for shape
                       inference
  --concurrency <n>    Maximum concurrent dry-run probes (capped at 8) (default:
                       "4")
  --format <format>    Output format: text or json (default: "text")
  -h, --help           display help for command
```

#### `dogsled mcp list-builders`

```text
Usage: dogsled extract mcp list-builders [options]

List contained MCP query filter builders

Options:
  --format <format>  Output format: text or json (default: "text")
  -h, --help         display help for command
```

#### `dogsled mcp list-tools`

```text
Usage: dogsled extract mcp list-tools [options] <integration>

List tools exposed by an MCP integration

Arguments:
  integration          Integration name

Options:
  --transport-id <id>  MCP transport id to use for multi-transport sources
  --format <format>    Output format: text or json (default: "text")
  -h, --help           display help for command
```

#### `dogsled mcp verify-redaction`

```text
Usage: dogsled extract mcp verify-redaction [options] <integration>

Dry-run a tool and print the redacted result or error

Arguments:
  integration          Integration name

Options:
  --transport-id <id>  MCP transport id to use for multi-transport sources
  --tool <name>        Tool name to dry-run
  --format <format>    Output format: text or json (default: "text")
  -h, --help           display help for command
```

#### `dogsled mcp serve`

```text
Usage: dogsled mcp serve [options]

Serve Dogsled MCP tools over stdio

Options:
  --transport <transport>   MCP transport: stdio
  --runner <path>           Path to SQL runner module with query(sql)
  --allow-unfiltered        Allow no-principal MCP reads with env double-gate
                            (default: false)
  --principal-id <id>       Default principal applied to every tool call
                            (required unless --allow-unfiltered).
  --principal-groups <csv>  Comma-separated groups attached to the default
                            principal (optional).
  --dialect <name>          Compiler target (choices: "snowflake", "bigquery",
                            "postgres", "databricks", "mysql", "duckdb",
                            "clickhouse", "pgvector", "redshift")
  --schema <schema>         Entity graph schema for entity tools
  -h, --help                display help for command
```

### `dogsled act`

```text
Usage: dogsled act [options] [action]

Execute an action from the Dogsled action registry

Options:
  --input <key=value>    Input key-value pairs
  --input-json <json>    Input as a JSON object
  --dry-run              Validate and build the request without executing it
                         (default: false)
  --list                 List available actions
  --describe             Show the action schema for the specified action
  --integration <name>   Filter by integration when listing actions
  --tag <tag>            Filter by tag when listing actions
  --yaml                 Emit structured output as YAML
  --project-root <path>  Dogsled Project root (default: current directory)
  -h, --help             display help for command
```

### `dogsled ai`

```text
Usage: dogsled ai [options] [command]

Test Dogsled model-role connections

Options:
  -h, --help      display help for command

Commands:
  test [options]  Run a small embedding and structured-generation probe
  help [command]  display help for command
```

#### `dogsled ai test`

```text
Usage: dogsled ai test [options]

Run a small embedding and structured-generation probe

Options:
  --connection <role>    platform.models role to test
  --config <path>        Path to dogsled.yml
  --project-root <path>  Dogsled Project root (default: current directory)
  --json                 Emit JSON
  --yaml                 Emit YAML
  -h, --help             display help for command
```

### `dogsled embed`

```text
Usage: dogsled embed [options] [command]

Embedding commands

Options:
  -h, --help      display help for command

Commands:
  run [args...]   Read protocol messages from stdin and enrich configured fields
  help [command]  display help for command
```

#### `dogsled embed run`

```text
Usage: dogsled embed run [options]

Read protocol messages from stdin and enrich configured fields with embeddings

Options:
  --config <path>        Path to an embedder config JSON file
  --config-json <json>   Inline embedder config JSON
  --json                 Emit structured JSON logs to stderr
  -v, --verbose          Verbose output
  -q, --quiet            Suppress non-error output
  --log-format <format>  Control log format: json or pretty
  --vector-plan <path>   Internal step of a pipeline run with vector column
                         instructions: the plan to embed each vector column by
                         (provider host only)
  -h, --help             display help for command
```

### `dogsled setup`

```text
Usage: dogsled setup [options] [command]

Recommend, write and check a project setup from a plain-English goal

Options:
  -h, --help           display help for command

Commands:
  describe [options]   Describe the setup questionnaire, catalog, presets, and
                       validation rules
  recommend [options]  Recommend integrations, a destination, schedules, and
                       required secret refs
  render [options]     Render dogsled.yml, repo docs, resume files, and
                       dashboard state from setup answers
  doctor [options]     Explain setup blockers and stale generated files in plain
                       English and JSON
  install [options]    Install the bundled Cowork setup assets into the current
                       or target repo
  export [options]     Export the bundled Cowork plugin and docs as a directory
                       or zip bundle
  help [command]       display help for command
```

#### `dogsled setup describe`

```text
Usage: dogsled setup describe [options]

Describe the setup questionnaire, catalog, presets, and validation rules

Options:
  --json      Output as JSON
  --verbose   Enable verbose output
  --quiet     Suppress non-error output
  -h, --help  display help for command
```

#### `dogsled setup recommend`

```text
Usage: dogsled setup recommend [options]

Recommend integrations, a destination, schedules, and required secret refs

Options:
  --goal <text>     Plain-English setup goal
  --answers <path>  Path to dogsled.setup.answers.yml (default:
                    "dogsled.setup.answers.yml")
  --write           Write the normalized recommendation back to the answers file
  --json            Output as JSON
  --verbose         Enable verbose output
  --quiet           Suppress non-error output
  -h, --help        display help for command
```

#### `dogsled setup render`

```text
Usage: dogsled setup render [options]

Render dogsled.yml, repo docs, resume files, and dashboard state from setup
answers

Options:
  --answers <path>  Path to dogsled.setup.answers.yml (default:
                    "dogsled.setup.answers.yml")
  --out-dir <dir>   Target directory (default: ".")
  --json            Output as JSON
  --verbose         Enable verbose output
  --quiet           Suppress non-error output
  -h, --help        display help for command
```

#### `dogsled setup doctor`

```text
Usage: dogsled setup doctor [options]

Explain setup blockers and stale generated files in plain English and JSON

Options:
  --answers <path>       Path to dogsled.setup.answers.yml (default:
                         "dogsled.setup.answers.yml")
  --config <path>        Path to dogsled.yml
  --project-root <path>  Dogsled Project root (default: current directory)
  --json                 Output as JSON
  --verbose              Enable verbose output
  --quiet                Suppress non-error output
  -h, --help             display help for command
```

#### `dogsled setup install`

```text
Usage: dogsled setup install [options]

Install the bundled Cowork setup assets into the current or target repo

Options:
  --dir <dir>  Target directory (default: ".")
  --json       Output as JSON
  --verbose    Enable verbose output
  --quiet      Suppress non-error output
  -h, --help   display help for command
```

#### `dogsled setup export`

```text
Usage: dogsled setup export [options]

Export the bundled Cowork plugin and docs as a directory or zip bundle

Options:
  --output <path>    Output path (default: "./dogsled-cowork-kit.zip")
  --format <format>  dir or zip (default: "zip")
  --json             Output as JSON
  --verbose          Enable verbose output
  --quiet            Suppress non-error output
  -h, --help         display help for command
```

### `dogsled skill`

```text
Usage: dogsled skill [options] [command]

Inspect and configure Project Skills

Options:
  --project-root <path>      Dogsled Project root (default: current directory)
  -h, --help                 display help for command

Commands:
  list [options]             List validated Project Skills
  show [options] <name>      Show one validated Project Skill
  validate [options] [name]  Validate Project Skills and their references
  configure [options]        Configure Codex and Claude Project Skill discovery
  sync [options]             Refresh and check Project Skill discovery adapters
  help [command]             display help for command
```

#### `dogsled skill list`

```text
Usage: dogsled skill list [options]

List validated Project Skills

Options:
  --yaml      Emit YAML output
  -h, --help  display help for command
```

#### `dogsled skill show`

```text
Usage: dogsled skill show [options] <name>

Show one validated Project Skill

Options:
  --yaml      Emit YAML output
  -h, --help  display help for command
```

#### `dogsled skill validate`

```text
Usage: dogsled skill validate [options] [name]

Validate Project Skills and their references

Options:
  --no-guide  Skip Project guide validation
  --yaml      Emit YAML output
  -h, --help  display help for command
```

#### `dogsled skill configure`

```text
Usage: dogsled skill configure [options]

Configure Codex and Claude Project Skill discovery

Options:
  --copy      Create managed copies instead of relative links
  --yaml      Emit YAML output
  -h, --help  display help for command
```

#### `dogsled skill sync`

```text
Usage: dogsled skill sync [options]

Refresh and check Project Skill discovery adapters

Options:
  --yaml      Emit YAML output
  -h, --help  display help for command
```

### `dogsled runner`

```text
Usage: dogsled runner [options] [command]

Validate and run Dogsled pipelines

Options:
  -h, --help                display help for command

Commands:
  validate [options]        Validate dogsled.yml configuration
  run [options] <pipeline>  Run a single pipeline from dogsled.yml
  help [command]            display help for command
```

#### `dogsled runner validate`

```text
Usage: dogsled runner validate [options]

Validate dogsled.yml configuration

Options:
  --config <path>        Path to dogsled.yml
  --project-root <path>  Dogsled Project root (default: current directory)
  --yaml                 Output as YAML
  --strict               Treat warnings as errors
  --json                 Output as JSON
  --verbose              Enable verbose output
  --quiet                Suppress non-error output
  -h, --help             display help for command
```

#### `dogsled runner run`

```text
Usage: dogsled runner run [options] <pipeline>

Run a single pipeline from dogsled.yml

Options:
  --config <path>                 Path to dogsled.yml
  --project-root <path>           Dogsled Project root (default: current
                                  directory)
  --full-refresh                  Ignore bookmarks and extract from the
                                  beginning
  --reconcile-schema <stream...>  One-shot Snowflake schema reconciliation
                                  (requires --full-refresh)
  --resource <name...>            Specific resources to extract
  --json                          Output machine-readable JSON logs
  --verbose                       Enable verbose output
  --quiet                         Suppress non-error output
  -h, --help                      display help for command
```

### `dogsled examples`

```text
Usage: dogsled examples [options] [command]

List or scaffold bundled example projects

Options:
  -h, --help             display help for command

Commands:
  list                   List available example projects
  init [options] <name>  Copy an example project into the current directory
  help [command]         display help for command
```

#### `dogsled examples list`

```text
Usage: dogsled examples list [options]

List available example projects

Options:
  -h, --help  display help for command
```

#### `dogsled examples init`

```text
Usage: dogsled examples init [options] <name>

Copy an example project into the current directory

Options:
  -d, --dir <path>  Target directory (default: ./<name>)
  -h, --help        display help for command
```

### `dogsled learn`

```text
Usage: dogsled learn [options]

Interactive CLI tutorial — learn Dogsled step by step

Options:
  --list            Show all phases with progress
  --reset           Clear all progress
  --section <name>  Jump to a named section (e.g. "Phase 4")
  --goto <n>        Jump to lesson number N
  --auto            Auto-advance on success (1.5s delay)
  --cli <cmd>       Override CLI binary (default: DOGSLED_CLI env or "dogsled")
  -h, --help        display help for command
```

### `dogsled onboarding`

```text
Usage: dogsled onboarding [options] [command]

Inspect tutorial progress and render its local data explorer

Options:
  -h, --help               display help for command

Commands:
  guide [options]          Read the bundled agent walkthrough
  status [options]         Show saved chapter progress and check results
  render [options]         Write the local HTML explorer
  verify [options] <step>  Run bounded data checks and save evidence for a step
  review [options] <step>  Record that the learner inspected current chapter
                           evidence
  help [command]           display help for command
```

#### `dogsled onboarding guide`

```text
Usage: dogsled onboarding guide [options]

Read the bundled agent walkthrough

Options:
  --yaml           Emit YAML output
  --tutorial <id>  Choose a bundled tutorial
  -h, --help       display help for command
```

#### `dogsled onboarding status`

```text
Usage: dogsled onboarding status [options]

Show saved chapter progress and check results

Options:
  --yaml           Emit YAML output
  --tutorial <id>  Choose a bundled tutorial
  -h, --help       display help for command
```

#### `dogsled onboarding render`

```text
Usage: dogsled onboarding render [options]

Write the local HTML explorer

Options:
  --yaml           Emit YAML output
  --tutorial <id>  Choose a bundled tutorial
  -h, --help       display help for command
```

#### `dogsled onboarding verify`

```text
Usage: dogsled onboarding verify [options] <step>

Run bounded data checks and save evidence for a step

Options:
  --yaml            Emit YAML output
  --tutorial <id>   Choose a bundled tutorial
  --ticket-id <id>  Check one retail transformation result without completing
                    the chapter
  --show-id <id>    Check one transformation result without completing the
                    chapter
  -h, --help        display help for command
```

#### `dogsled onboarding review`

```text
Usage: dogsled onboarding review [options] <step>

Record that the learner inspected current chapter evidence

Options:
  --yaml                 Emit YAML output
  --tutorial <id>        Choose a bundled tutorial
  --checkpoint <sha256>  Only review the evidence shown in a saved page
  -h, --help             display help for command
```
