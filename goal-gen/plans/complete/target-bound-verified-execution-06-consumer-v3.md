---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-05-protocol-v3-and-release]
linear: GOAL-72
---

# Plan: Consumer v3 (`yellow-plugins`)

> **Status: SHIPPED** in yellow-plugins #2026 (`cad7b9b`, 2026-12-13): pins goal-gen 0.5.0 and adds
> the Protocol v3 validators and the user-only `/goal:run-target-bound`. Released as yellow-goal plugin 0.5.0.

## Context
Paired consumer half in `yellow-plugins` (modeled on `plans/complete/approval-gated-real-execution-05-consumer-v2.md`). Pins the released `goal-gen` `0.5.0` tarball, adds Protocol v3 capability and stream validators accepting `targetRepositoryHonored: true` and `candidateCommit`/`candidateBranch`, and exposes a user-only target-bound command (`disable-model-invocation: true`) tested only against a fake engine.

> **Cross-repo location:** This shell is planned and archived in `yellow-goal` for dependency tracking; the implementation PR lands in `yellow-plugins` and archival cites that PR number.

## Produces (`yellow-plugins`)
- Pin to released `goal-gen` `0.5.0` tarball with green blocking compatibility gate
- Protocol v3 validators (`capabilities --json --protocol v3`, `run.start` with `targetRepositoryHonored: true` / `baseSha` / `maxAttempts`, multi-attempt `run.spend`, `run.summary` with `candidateCommit` / `candidateBranch` on `verified`)
- User-only target-bound command (`disable-model-invocation: true`): manifest display, approval-path forwarding, never passes `--yes`, cannot mint approvals, reports cumulative spend, bundle path, and `candidateBranch`
- Fake-engine test suite (zero real `claude` spawns); v1/v2 commands unchanged

## Consumes
- Released `goal-gen` `0.5.0` tarball & Protocol v3 contract — from Shell 05 (`GOAL-71`)

## Covers Spec Requirements
- R32
- R33
- R34

## Implementation Steps (High-Level)
1. **Pin `0.5.0`** — Update tarball pin + SHA-256 and pass `yellow-plugins` compatibility gate.
2. **Protocol v3 validators** — Add v3 discovery, `run.start`, multi-attempt `run.spend`, and `run.summary` validators without altering v1/v2 behavior.
3. **User-only command & tests** — Add the `disable-model-invocation: true` target-bound command and fake-engine test coverage.

## Open Questions
- None
