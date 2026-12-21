---
spec: plans/specs/target-bound-verified-execution.md
spec-r-ids: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18, R19, R20, R21, R22, R23, R24, R25, R26, R27, R28, R29, R30, R31, R32, R33, R34, R35, R36]
depends_on: [target-bound-verified-execution-05-protocol-v3-and-release, target-bound-verified-execution-06-consumer-v3]
linear: GOAL-73
---

# Plan: Live target-bound acceptance run (human-run)

## Context
Final spend-incurring proof of Target-Bound Verified Single-Milestone Execution (`VS Layer 5`). A human operator approves and runs one real target-bound milestone on the released `goal-gen` `0.5.0` engine against a pinned commit of `yellow-goal` (`npm run typecheck` + targeted `vitest`, `goal-gen/node_modules` `--ro-mount`), verifies the published `refs/heads/goal-gen/candidate/<approvalId>` branch, replays `acceptance reproduce` in a fresh process inside `bwrap --unshare-net`, and records the evidence in a docs PR. An autonomous session may prepare the evidence template and docs PR, but never runs the worker.

## Produces
- Recorded approval metadata, spend ledger, durable bundle, `acceptance reproduce` result, `SourceCanary` proof, and `git diff <baseSha>..goal-gen/candidate/<approvalId>` under workspace `runtime/`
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
3. **Inspect & reproduce** — Human verifies `HEAD`/working tree untouched, inspects `git diff <baseSha>..goal-gen/candidate/<approvalId>`, and runs `acceptance reproduce <bundleDir> --approval <approvalPath>` in a fresh process.
4. **Record** — Open docs PR with recorded evidence and legacy-path retirement follow-up.

## Proposed operator inputs (2026-12-12, unexecuted)

Follow the [runbook](../../docs/operator-target-bound-run.md) once the human prerequisites are met.
The consumer (TBX-06) has since shipped in
[yellow-plugins #2026](https://github.com/KingInYellows/yellow-plugins/pull/2026) (head `df08b2a`,
merged as `cad7b9b` on 2026-12-13). It pins goal-gen 0.5.0, and `Released Goal Engine
Compatibility` passed on both commits.

- Verify the [released 0.5.0 tarball](https://github.com/KingInYellows/yellow-goal/releases/download/v0.5.0/goal-gen-0.5.0.tgz)
  against SHA-256 `fff0f99d1b849782ec67239377d7d5156a6dd6c05fdc9c777f6be16bef5e53ee`.
  Pin the local yellow-goal target to `3b8e85eac6276e71cad9c61b111d8d589975dc1b` (peeled release tag).
  This release predates the reliability follow-ups.
- Proposed milestone and sole allowed path — add a regression test for a local path containing
  a redundant `./` component in `goal-gen/tests/paths/repository-identity.test.ts`. Allow reading
  the checkout and editing only that file. Run checks individually.
- Mount `goal-gen/node_modules` read-only after preparing the pinned lockfile with `npm ci` from
  `goal-gen/`. Use `cwd` `goal-gen` for both required checks, `typecheck` running `npm run typecheck`
  and `paths` running `node node_modules/vitest/vitest.mjs run --configLoader runner tests/paths`.
- Propose subscription auth, 12 turns, 2 attempts, USD 0.50 per attempt and USD 1.00 total,
  120000 ms per action and 600000 ms overall. The operator must review the entire manifest.

Keep private evidence under a fresh `runtime/tbx-07/<name>/` outside the target, with
`request.json`, `manifest.json`, `approval.json`, `events.jsonl`, `stderr.txt`, `spend.jsonl`,
`bundle/`, `reproduce.json` and before/after checkout evidence. Leave the ledger and bundle
destinations absent until the run. Record only sanitized observations in the later docs PR.

**Pending observation** — actual target path, manifest hash, approval ID and
times, event run ID, attempt outcomes, ledger entries and measured spend (unknown stays unknown),
exit and terminal summary, `COMPLETE`, candidate ref/commit/tree and parent, allowed diff,
before/after HEAD, index and working-tree comparison, fresh replay verdict and mount digest,
operator decision or blocker. No acceptance has been performed.

## Open Questions
- None
