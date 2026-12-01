# Legacy and broken configuration

This automated check confirms that Dogsled accepts deprecated field names with a
warning and rejects conflicting, retired, and malformed configuration with clear
errors. It's a safety check, not a data project to follow, and it never opens a
network connection.

## What the check covers

- Deprecated field names from earlier Dogsled Cloud projects, which pass validation
  with a `DOGSLED_LEGACY_BLUEPRINT_KEY` warning for each name.
- A file that sets a deprecated name and its current name to different values, which
  fails with `LEGACY_KEY_CONFLICT`.
- A retired managed destination type, which fails with a hint to use
  `dogsled_managed`.
- A pipeline manifest with an unsupported version, which fails with
  `unsupported_version`.
- A `dogsled.yml` file with malformed YAML, which fails with a structured error that
  names the line and shows no stack trace.
- Dry-run load plans that read an integration file or a load file, and an error that
  names an environment variable that isn't set.

The check uses retired field names on purpose, so that you can reproduce each
migration. For the current names, see
[Deprecated field names](../../docs/guides/dogsled-cloud.md#deprecated-field-names).

## Before you begin

Clone the Dogsled Core repository and set it up with `pnpm run setup`.

## Run the check

To run the check, run the following command from the repository root:

```bash
pnpm e2e:old-formats
```

## Limitations

Dogsled doesn't recognize the retired name of the root configuration file. For that
file, `dogsled doctor` reports that it can't find a Dogsled project instead of
explaining how to migrate. The check confirms that this error has no stack trace.

## What's next

- [Dogsled Cloud and Dogsled Core](../../docs/guides/dogsled-cloud.md): see which fields
  only an orchestrator such as Dogsled Cloud uses, and their current names.
- [Secret redaction](../secret-redaction/): run another safety check.
