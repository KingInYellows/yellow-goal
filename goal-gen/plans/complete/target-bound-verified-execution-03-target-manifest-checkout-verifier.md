---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-00-docs-and-executor-split, target-bound-verified-execution-01-sandbox-adapter-bwrap]
linear: GOAL-69
---

# Plan: Target-bound manifest, isolated checkout, offline verifier & branch publisher

> **Status: SHIPPED** in #155 (`42e9a65`, 2026-12-03).

## Context
Builds the repository-handling, manifest/approval extensions, filtered candidate patch extraction, clean-checkout offline VS-04 verification (`bwrap --unshare-net`), `acceptance reproduce` support, and non-force local candidate branch publication needed by the target-bound engine.

## Produces
- Target-bound manifest schema, CLI flags (`baseSha`, milestone prompt, `allowedPaths`, `requiredChecks`, `roMounts`, `maxAttempts`), read-only `baseSha` / `roMounts` validation (`BASE_SHA_UNKNOWN`, `RO_MOUNT_INVALID`), and `run approve` `/dev/tty` display
- Isolated detached `baseSha` checkout materializer (`os.tmpdir()`, never `git worktree add` on `target.repository`) + `SourceCanary` helper (capturing resolved `HEAD` commit OID alongside `.git/HEAD` and `.git/index` digests)
- Filtered `candidate.patch` extractor (seeding an isolated temporary `GIT_INDEX_FILE` from `baseSha` via `pinnedGit read-tree baseSha`, updating/removing only descriptor-safe (`O_NOFOLLOW`/regular-file/size-checked) validated entries inside `allowedPaths` via `update-index`, and generating `candidate.patch` via `pinnedGit diff --cached --binary --no-ext-diff --no-textconv baseSha` so out-of-scope edits, untouched files, and post-validation symlink swaps cannot leak) + `outOfScopeChanges` evidence (pure Layer-4a semantics)
- Clean-checkout VS-04 offline verifier inside `bwrap --unshare-net` (excluding kernel `MS_RDONLY` `roMounts` from mutation detection while verifying pre/post `roMounts` provenance digest) and target-bound `acceptance reproduce <bundleDir> --approval <approvalPath>` (validating trusted approval schema/`manifestHash`/`requiredChecksDigest`/fields without rejecting consumed markers or post-run wall-clock expiry, plus `roMounts` provenance digest)
- Non-force local candidate branch publisher (`refs/heads/goal-gen/candidate/<runId>` off `baseSha`, called only on `verified`)
- Zero-spend disposable-repo unit and integration tests

## Consumes
- `TBX` spec (`R8–R21`) — from Shell 00 (`GOAL-66`)
- `SandboxAdapter` / `BwrapSandboxAdapter` — from Shell 01 (`GOAL-67`)

## Covers Spec Requirements
- R8
- R9
- R10
- R11
- R12
- R13
- R14
- R15
- R16
- R17
- R18
- R19
- R20
- R21

## Implementation Steps (High-Level)
1. **Manifest & approval** — Implement target-bound manifest validation, `manifestHash`, `BASE_SHA_UNKNOWN` / `RO_MOUNT_INVALID` refusals, and `run approve` display.
2. **Checkout & extraction** — Implement detached `baseSha` materializer, `SourceCanary`, and pure Layer-4a filtered `candidate.patch` + `outOfScopeChanges` extraction.
3. **Offline verifier & reproduce** — Implement clean-checkout `bwrap --unshare-net` VS-04 observer/recorder/decider (`roMounts` handling) and `acceptance reproduce` replay.
4. **Branch publisher & tests** — Implement non-force local candidate branch publisher and prove all invariants against disposable git repos.

## Open Questions
- None
