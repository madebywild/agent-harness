# `packages/toolkit/src/versioning/migrate.ts`

## Purpose

Executes explicit schema migration with safety rails (backup snapshot + atomic writes) and preservation of applied ownership.

## Main API

- `runMigration(paths, { to?, dryRun? })`

## Behavior notes

- Rejects downgrade attempts (`MIGRATION_DOWNGRADE_UNSUPPORTED`) when files are newer than supported CLI schema.
- Blocks on invalid/missing version metadata before writes.
- Migrates the lock in place and reconstructs the output index from its ownership records. The next plan previews output moves and collision checks.
- A lock-only upgrade preserves the current manifest byte for byte. Historical `prompt` lock rows map to `prompt_section` after the manifest and sources have been converted.
- Version-only YAML updates preserve comments in behavior maps and provider overrides. Backups keep their own Git ignore file and use a private snapshot directory.
- Completes repairs to current-version state first. During a lock upgrade, the reconstructed managed index is published before the new lock, so a failed publication can be retried.
- Supports `dryRun` to report planned actions without touching disk.
