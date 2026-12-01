# `packages/toolkit/src/planner.ts`

## Purpose

Transforms loaded canonical state into:

- deterministic desired artifacts
- filesystem operations (`create|update|delete|noop`)
- next lock payload
- next managed-index payload
- diagnostics

## Exported API

- `buildPlan(paths, loaded, previousLock)`

## Planning flow

- Builds provider adapters and renders prompt-section/skill/MCP/subagent/hook artifacts for enabled providers (prompt-sections compose into one system-prompt artifact per output path).
- Supports composite provider-state rendering (`renderProviderState`) for shared artifacts (Codex `.codex/config.toml`).
- Supports dedicated hook rendering (`renderHooks`) for providers with separate hook files.
- Normalizes artifact paths and coalesces by path.
- Detects output collisions (`OUTPUT_PATH_COLLISION`):
  - Codex and Antigravity can co-own the same native instructions or skill file when source owners and bytes agree
  - conflicting owners, bytes, or explicit colliding path overrides block apply
  - artifacts targeting harness or Git metadata block apply
- Compares desired outputs with disk state and the last applied lock. An index entry alone cannot authorize a write.
  - missing file => `create`
  - changed projection plus conflicting local edits => `STALE_OUTPUT_MODIFIED`
  - managed with a change on only one side => `update`
  - managed + unchanged => `noop`
  - unmanaged existing target => `OUTPUT_COLLISION_UNMANAGED` diagnostic
- Checks stale outputs against their last-applied hashes. Edited files block the entire apply. New writes precede deletions. Interrupted creations and updates retain hard-link receipts in an ignored directory. Apply and migration serialize publication with a workspace lock.

## Lock/index behavior

- Lock payload includes manifest fingerprint, entity/output hashes, and the providers owning each output.
- Hook entities participate in lock entity records.
- `generatedAt` remains byte-stable when semantic lock payload is unchanged.
- Managed index tracks:
  - `managedSourcePaths` from manifest source/overrides
  - `managedOutputPaths` from desired artifact set
