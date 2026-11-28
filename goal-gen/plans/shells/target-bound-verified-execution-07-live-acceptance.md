---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-05-protocol-v3-and-release, target-bound-verified-execution-06-consumer-v3]
linear: GOAL-73
---

# Plan: Live target-bound acceptance run (human-run)

## Context
Final spend-incurring proof of Target-Bound Verified Single-Milestone Execution (`VS Layer 5`). A human operator approves and runs one real target-bound milestone on the released `goal-gen` `0.5.0` engine against a pinned commit of `yellow-goal` (`npm run typecheck` + targeted `vitest`, `goal-gen/node_modules` `--ro-mount`), verifies the published `refs/heads/goal-gen/candidate/<runId>` branch, replays `acceptance reproduce` in a fresh process inside `bwrap --unshare-net`, and records the evidence in a docs PR. An autonomous session may prepare the evidence template and docs PR, but never runs the worker.

## Produces
- Recorded approval metadata, spend ledger, durable bundle, `acceptance reproduce` result, `SourceCanary` proof, and `git diff <baseSha>..goal-gen/candidate/<runId>` under workspace `runtime/`
- Docs PR capturing the evidence and measured multi-attempt/single-attempt cost
- Follow-up ticket/note to retire legacy `--executor claude-code` (once `AGX-R35` is also closed)

## Consumes
- Released `goal-gen` `0.5.0` engine & runbook — from Shell 05 (`GOAL-71`)
- `yellow-plugins` v3 consumer — from Shell 06 (`GOAL-72`)

## Covers Spec Requirements
- R36

## Implementation Steps (High-Level)
1. **Prepare** — Build pre-run manifest flags and evidence template for a pinned `yellow-goal` `baseSha` (zero spend).
2. **Operator approve & run** — Human runs `run approve` at a TTY and executes `--protocol v3 --executor agx-claude-code` once within approved caps.
3. **Inspect & reproduce** — Human verifies `HEAD`/working tree untouched, inspects `git diff <baseSha>..goal-gen/candidate/<runId>`, and runs `acceptance reproduce <bundleDir> --approval <approvalPath>` in a fresh process.
4. **Record** — Open docs PR with recorded evidence and legacy-path retirement follow-up.

## Open Questions
- None
