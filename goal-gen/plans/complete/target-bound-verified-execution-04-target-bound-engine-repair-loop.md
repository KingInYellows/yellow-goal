---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-00-docs-and-executor-split, target-bound-verified-execution-02-sandbox-probe, target-bound-verified-execution-03-target-manifest-checkout-verifier]
linear: GOAL-70
---

# Plan: Target-bound engine and bounded repair loop

> **Status: SHIPPED** in #164 (`869701e`, 2026-12-04).

## Context
Wires together the dedicated real-run executor (`GOAL-15`), `BwrapSandboxAdapter` (validated by the Shell 02 probe `GOAL-68`), and target-bound manifest/checkout/verifier/branch-publisher (`GOAL-69`) into `backend/src/real-run/target-bound-engine.ts` with a bounded `maxAttempts` (`1..3`) repair loop and full fake-worker test coverage.

## Produces
- `backend/src/real-run/target-bound-engine.ts` (pre-consumption refusals, consumption + destination reservations, `SourceCanary`, `maxAttempts` repair loop, cumulative `totalUsd` + `runWallClockMs`, loop detection, per-attempt `run.spend`/ledger, two-phase finalization on `verified` only: pre-check `refs/heads/goal-gen/candidate/<runId>` non-existence (`CANDIDATE_REF_EXISTS`), write bundle artifacts via held parent descriptors without `COMPLETE` yet, non-force candidate branch publish with old-oid `0{40}`, then write `COMPLETE` — rolling back the ref if `COMPLETE` fails and failing closed without emitting `verified` or `candidateCommit`/`candidateBranch`, cleanup on all paths)
- Zero-spend fake-worker test suite (`tests/real-run/target-bound-engine.test.ts`) covering single-attempt pass, reject→repair→pass, identical-failure loop stop, cumulative USD cap, cancel/wall-clock cleanup, and zero branch creation on failure

## Consumes
- Dedicated real-run `Executor` (`GOAL-15`) — from Shell 00 (`GOAL-66` / `GOAL-15`)
- `bwrap` + `claude -p` probe decisions — from Shell 02 (`GOAL-68`)
- Target-bound manifest, checkout, offline verifier, and branch publisher — from Shell 03 (`GOAL-69`)

## Covers Spec Requirements
- R22
- R23
- R24
- R25
- R26
- R27
- R35 (fake-worker loop suite)

## Implementation Steps (High-Level)
1. **Engine orchestration** — Implement pre-consumption checks, consumption/reservation, and `SourceCanary` lifecycle.
2. **Bounded repair loop** — Implement `attempt = 1..maxAttempts`, cumulative `totalUsd` (`min(perActionUsd, remainingTotalUsd)`), out-of-scope residue stripping between attempts, structured failure prompt injection, and loop detection.
3. **Publish & fake-worker tests** — Pre-check candidate ref non-existence (`CANDIDATE_REF_EXISTS`), wire two-phase bundle artifact write → non-force branch publish on `verified` only → `COMPLETE` marker write (with compare-and-delete ref rollback if `COMPLETE` fails, failing closed as `worker-failed` / `candidate-publish-failed` or `evidence-destination-refused` without `verified` or `candidateCommit`/`candidateBranch`), cleanup on all paths, and build the zero-spend fake-worker test suite.

## Open Questions
- None (probe decisions already landed from Shell 02 `GOAL-68`).
