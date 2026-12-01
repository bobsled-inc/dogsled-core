# Network audit

This automated check traces every network connection that the Dogsled CLI makes while
it runs three other showcases, and fails if the CLI contacts any address other than
the loopback services that the showcases configure. It's a safety check, not a data
project to follow.

## What the check covers

- Socket operations across the complete CLI process tree, including native DuckDB
  code.
- The [golden-path quickstart](../golden-path-quickstart/), the
  [mock API pipeline](../mock-api-pipeline/), and the
  [PostgreSQL pipeline](../postgres-pipeline/) showcases, run under the trace.
- Real IPv4 and IPv6 destinations. Only the loopback addresses `127.0.0.1`, `::1`,
  and `::ffff:127.0.0.1` pass.

## Before you begin

- Clone the Dogsled Core repository and set it up with `pnpm run setup`.
- Install Docker. The check starts a disposable PostgreSQL server.
- On Linux, install `strace`.

## Run the check

To run the check, run the following command from the repository root:

```bash
pnpm e2e:network-audit
```

On Linux, the check traces the CLI with `strace --seccomp-bpf`, so only the traced
socket calls stop the process. Before the trace starts, a preparation step downloads
the public DuckDB extensions through the public SQL runner. The check copies only the
native extension files into a fresh home folder, and the first CLI command in that
folder runs under the trace.

On other operating systems, such as macOS, the check packs the CLI and runs the same
native trace in a clean Linux container. The container shares only the network
namespace of the check's own PostgreSQL container. The `pnpm e2e:outsider` run uses
the same path.

The check saves the raw trace and a summary of the observed addresses in
`test-results/e2e/`, which Git ignores. It doesn't use a JavaScript HTTP mock or
patched networking code as evidence.

DNS resolver stubs, such as `127.0.0.53` and `127.0.0.11`, aren't on the list of
accepted addresses, so a DNS query fails the check even when a local resolver
forwards it.

## What's next

- [Secret redaction](../secret-redaction/): check that secrets never appear in
  output or saved files.
- [Examples](../README.md): run the other showcases.
