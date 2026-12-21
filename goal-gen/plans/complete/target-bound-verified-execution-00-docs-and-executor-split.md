---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: []
linear: GOAL-66
---

# Plan: Docs, ADR-0022, and real-run executor split (`GOAL-15`)

> **Status: SHIPPED** in #151 (`9a92902`, docs, ADR-0022 and spec, GOAL-66) and #152 (`3765116`, the executor
> split, GOAL-15), 2026-12-03.

## Context
Establishes the foundational planning artifacts for Target-Bound Verified Single-Milestone Execution (`VS Layer 5` / `Provider Protocol v3`): `ADR-0022`, `TBX-R1..R36` spec, brainstorm record, PRD/VS-spec phasing updates, and shells `00`–`07`. The companion Slice 0 code cleanup (`GOAL-15`, extracting real-run execution out of dual-mode `ClaudeCodeExecutor`) lands before Shell 04 wires the target-bound engine, while the Layer-4a live acceptance (`AGX-R35`, `plans/shells/approval-gated-real-execution-06-live-acceptance.md`) proceeds in parallel as a human gate.

## Produces
- `docs/brainstorms/2026-11-28-target-bound-verified-execution-brainstorm.md`
- `docs/decisions/0022-target-bound-verified-execution.md` and `docs/decisions/README.md` index entry
- `plans/specs/target-bound-verified-execution.md` (`TBX-R1..R36`)
- Updated `plans/specs/verified-single-milestone-execution.md` (Layer 5 row) and `docs/prd.md` (§11, §12)
- Executable decomposition shells `plans/shells/target-bound-verified-execution-00..07-*.md`
- Dedicated real-run `Executor` class split out of `ClaudeCodeExecutor` (`GOAL-15`)

## Consumes
- Existing Layer-4a/4b architecture, `ADR-0009`, `ADR-0018`, `ADR-0020`, `ADR-0021`, and `ClaudeCodeExecutor`

## Covers Spec Requirements
- R1

## Implementation Steps (High-Level)
1. **Docs & ADR** — Author brainstorm, `ADR-0022`, `TBX` spec (`R1..R36`), PRD/VS-spec updates, and shells `00`–`07` (`GOAL-66`).
2. **Executor split (`GOAL-15`)** — Extract a dedicated real-run `Executor` implementation out of `ClaudeCodeExecutor`, remove all `this.realRun` branches from legacy `ClaudeCodeExecutor`, and update the static `bypassPermissions` guard tests.

## Open Questions
- None (probe-dependent defaults are explicitly deferred to Shell 02 `GOAL-68`).
