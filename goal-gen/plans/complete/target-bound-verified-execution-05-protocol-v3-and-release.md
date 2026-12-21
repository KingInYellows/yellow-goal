---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-04-target-bound-engine-repair-loop]
linear: GOAL-71
---

# Plan: Provider Protocol v3, operator runbook/CI recipe & `v0.5.0` release

> **Status: SHIPPED** in #167 (`3b8e85e`, 2026-12-09), released as goal-gen `0.5.0` from the
> operator-cut `v0.5.0` tag.

## Context
Shipped `yellow-plugins` v2 consumers reject `targetRepositoryHonored: true` (`AGX-R29`). This shell exposes target-bound runs exclusively over `yellow-goal/provider-protocol/v3` (keeping v1 and v2 byte-identical), ships the operator runbook and zero-spend CI rehearsal gate, bumps `goal-gen` to `0.5.0`, and publishes the release tarball for `yellow-plugins`.

## Produces
- `yellow-goal/provider-protocol/v3` (`capabilities --json --protocol v3` with `run.target-bound`, `run --protocol v3 --executor agx-claude-code` streaming `run.start` with `targetRepositoryHonored: true` / `baseSha` / `maxAttempts`, per-attempt `run.spend`, and `run.summary` with `candidateCommit` / `candidateBranch` on `verified`, rejecting `--yes` and legacy `--executor claude-code`)
- `docs/operator-target-bound-run.md` and zero-spend `scripts/operator-target-bound-recipe.sh` wired into `.github/workflows/ci.yml` (`operator-recipe` job)
- `goal-gen` `0.5.0` version bump and GitHub Release `goal-gen-0.5.0.tgz` (human-cut annotated `v0.5.0` tag)

## Consumes
- Target-bound engine — from Shell 04 (`GOAL-70`)

## Covers Spec Requirements
- R28
- R29
- R30
- R31
- R35 (runbook & CI rehearsal)

## Implementation Steps (High-Level)
1. **Protocol v3 CLI & events** — Add `--protocol v3` capabilities and target-bound stream runner while pinning v1/v2 golden tests byte-identical.
2. **Runbook & CI recipe** — Author `docs/operator-target-bound-run.md` and `scripts/operator-target-bound-recipe.sh` driving the fake-worker harness in CI.
3. **Bump & release** — Bump `package.json` / `package-lock.json` to `0.5.0`, verify CI green, and have the human operator cut the annotated `v0.5.0` tag.

## Open Questions
- None
