---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-00-docs-and-executor-split]
linear: GOAL-67
---

# Plan: SandboxAdapter and bubblewrap (`bwrap`) backend

> **Status: SHIPPED** in #153 (`296c9d5`, 2026-12-03). Review leftovers landed in #158 (`8ab050f`, GOAL-75).

## Context
Target-bound milestones allow the worker to run sandboxed `Bash` commands inside an isolated `baseSha` checkout and run `requiredChecks` offline without host credential exposure. This shell implements the pluggable `SandboxAdapter` contract and the primary Linux `bwrap` backend with fail-closed preflight and zero-spend CI confinement fixtures.

## Produces
- `backend/src/sandbox/` interface (`SandboxAdapter`, worker/verifier sandbox specs, `preflight()`, execution results)
- `BwrapSandboxAdapter` (fail-closed `preflight()` with actionable userns/AppArmor/LXC diagnostics, worker mount/namespace profile with `roMounts` + isolated checkout + `--unshare-pid --unshare-ipc --unshare-uts`, verifier `--unshare-net` + stripped env + private `/tmp` (`TMPDIR=/tmp`), process-group `SIGTERM → SIGKILL` escalation)
- Zero-spend `bwrap` confinement CI test suite (`tests/sandbox/bwrap-sandbox.test.ts`) and `bubblewrap` package setup in `.github/workflows/ci.yml` and `.github/workflows/release.yml` (`ubuntu-latest`)

## Consumes
- `ADR-0022` and `TBX` spec (`R2–R7, R35`) — from Shell 00 (`GOAL-66`)

## Covers Spec Requirements
- R2
- R3
- R4
- R5
- R6
- R7
- R35 (CI `bwrap` fixtures)

## Implementation Steps (High-Level)
1. **Interface & preflight** — Define `SandboxAdapter` types and implement `BwrapSandboxAdapter.preflight()` failing closed with `SANDBOX_UNAVAILABLE`.
2. **Worker & verifier profiles** — Build read-only toolchain + `roMounts` + `--bind` checkout profiles, verifier `--unshare-net` + stripped env + `TMPDIR=/tmp`, and process-group `SIGTERM → SIGKILL` teardown.
3. **CI fixtures** — Install `bubblewrap` in CI `ubuntu-latest` and prove host-read denial, outside-write denial, `roMounts` `EROFS`, `--unshare-net` socket failure, and descendant kill.

## Open Questions
- Minimal `$HOME`/`.claude` credential mount topology for live `claude -p` is verified empirically in Shell 02 (`GOAL-68`).
