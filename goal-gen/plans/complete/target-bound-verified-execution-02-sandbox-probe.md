---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-01-sandbox-adapter-bwrap]
linear: GOAL-68
---

# Plan: Human gate — `bwrap` + `claude -p` sandbox probe

> **Status: SHIPPED** in #154 (`b215388`, runbook and probe harness). The operator ran the probe on
> 2026-12-03; #162 (`8622a34`) records the verdicts and measured defaults, which answer the open
> questions below. See `tests/spikes/sandbox-probe-findings.md`.

## Context
Before finalizing the target-bound worker engine (Shell 04), a human operator must empirically verify how `claude -p` behaves inside `BwrapSandboxAdapter` for both `subscription` and `api-key` auth modes, with sandboxed `Bash` enabled and `roMounts` active. Never run spending probe steps from CI or an autonomous session.

## Produces
- `docs/operator-sandbox-probe.md` (human operator runbook)
- `tests/spikes/sandbox-probe.ts` (zero-spend `preflight`/flags subcommand + `--confirm-spend` TTY probe)
- `tests/spikes/sandbox-probe-findings.md` (recorded verdicts, minimal `$HOME`/`.claude` mount strategy, measured cost/turns/timeouts, and decisions for Shell 04)

## Consumes
- `BwrapSandboxAdapter` — from Shell 01 (`GOAL-67`)

## Covers Spec Requirements
- R35 (human-run `bwrap` + `claude -p` probe gate)

## Implementation Steps (High-Level)
1. **Author probe harness & runbook** — Build zero-spend `sandbox-probe.ts` and `docs/operator-sandbox-probe.md` (no spend).
2. **Human probe run** — Human runs `subscription`, `api-key`, `Bash` edit/typecheck, and negative escape checks (`verdict: "escape"` stops work for redesign).
3. **Record findings** — Land `tests/spikes/sandbox-probe-findings.md` in a docs PR to unblock Shell 04 (`GOAL-70`).

## Open Questions
- Minimal `$HOME`/`.claude` mount strategy inside `bwrap` for subscription auth.
- Target-bound default `maxTurns`, `perActionUsd`, and timeouts.
- Any tmpfs/cache mounts needed by `tsc`/`vitest` under `--unshare-net`.
