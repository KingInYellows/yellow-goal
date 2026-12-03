# Brainstorm — Target-Bound Verified Single-Milestone Execution (VS Layer 5 / Protocol v3)

- **Date:** 2026-11-28
- **Status:** Decided — the operator confirmed D1–D11 via `/grill-me` on 2026-11-28 against `main` (`54c21dd`, `goal-gen` `v0.4.0`). Design only; nothing here authorizes running a real executor or spending money.
- **Linear Epic:** `GOAL-65` (`TBX-00` `GOAL-66` through `TBX-07` `GOAL-73`, plus linked Slice 0 debt `GOAL-15`).
- **Human-control constraint:** Every spending step (the `bwrap` + `claude -p` probe, `TBX-R35`; the live target-bound acceptance run, `TBX-R36`; and the remaining Layer-4a live acceptance `AGX-R35`) is executed only by a human operator at a controlling terminal, never from CI or an autonomous agent session. `bypassPermissions` remains unreachable on every approved path.

## Context

Verified against `main` (`54c21dd`, `goal-gen` `v0.4.0`):

- **Layer 4a & 4b shipped, scratch-only.** `goal-gen` `0.3.0`/`0.4.0` shipped `yellow-goal/provider-protocol/v2`, `run manifest`, TTY-only fresh-challenge `run approve` (`ADR-0021`), canonical evidence destinations with exclusive reservation sentinels (`AGX-R8a`), `agx-claude-code` on `config-repair@2`, captured-base scratch seeds (`#88`), and split extractor/executor models (`v0.4.0`). `yellow-plugins` #1013 shipped the paired v2 consumer. `targetRepositoryHonored` is still `false` everywhere.
- **Shipped Layer-4a open items:** Shell 06 (`plans/shells/approval-gated-real-execution-06-live-acceptance.md`, `AGX-R35`) remains open as a human gate, `GOAL-15` (splitting real-run mode out of dual-mode `ClaudeCodeExecutor`) is in the backlog, and retiring legacy `--executor claude-code` waits until real target-bound execution lands.
- **Consumer v2 boundary (`AGX-R29`):** Shipped `yellow-plugins` v2 validators explicitly reject any real-run stream with `targetRepositoryHonored: true`. Target-bound runs therefore require a new `yellow-goal/provider-protocol/v3` rather than altering v1 or v2 semantics.
- **Why OS sandboxing moves ahead of M2 containers:** In Layer 4a, `Bash` was hard-denied because `acceptEdits` + `--allowedTools` cannot confine shell commands on the host (`ADR-0009` placed per-run containers at M2). Real target-bound engineering milestones need the worker to run typechecks and tests (`Bash`) inside an isolated checkout while keeping the host filesystem and `target.repository` safe — and independent offline verification needs `--unshare-net` and zero credentials.

## Key Decisions (confirmed by operator 2026-11-28)

| # | Decision Area | Agreed Choice |
|---|---|---|
| **D1** | Strategic track | Target-bound Verified Single-Milestone Execution (`targetRepositoryHonored: true`): real `target.repository` + immutable `baseSha` → independently verified candidate commit/branch or evidence-backed blocker (still no auto-merge, push, publish, or deploy). |
| **D2** | Layer-4a follow-ups | Include `GOAL-15` (split real-run executor out of `ClaudeCodeExecutor`) as Slice 0 cleanup; close `AGX-R35` in parallel as a human gate; defer retiring legacy `--executor claude-code` until after target-bound lands. |
| **D3** | Repo materialization | Isolated engine-owned detached checkout at `baseSha` in `os.tmpdir()` + `SourceCanary` (`HEAD` + `index` digests; `target.repository` is never mounted writable). Never runs `git worktree add` inside `target.repository`. |
| **D4** | Milestone & checks | Operator-approved milestone manifest (`baseSha`, milestone prompt, `allowedPaths`, explicit `requiredChecks` `{id, command, cwd}`) hashed into `manifestHash`. Engine verifies in a separate clean checkout of `baseSha` + filtered `candidate.patch` via the VS-04 observer/recorder/decider. |
| **D5** | OS Sandbox | Pluggable `SandboxAdapter` with **`bubblewrap` (`bwrap`)** as the primary Linux backend + fail-closed `preflight()`. Worker runs in `bwrap` with sandboxed `Bash` enabled; verifier runs in `bwrap --unshare-net` (zero network, zero credentials). |
| **D6** | Dependencies | Manifest-declared read-only dependency bind-mounts (`roMounts`, e.g. `goal-gen/node_modules`, kernel `MS_RDONLY`, hashed into `manifestHash`). Lockfile-mutating milestones and offline bootstrap caches are deferred. |
| **D7** | Verified output artifact | `target.repository` is never mounted writable during worker execution or verification (with `HEAD` + `index` integrity confirmed by `SourceCanary`), and the durable VS-04 bundle is persisted before non-force ref publish. **Only on `verified`**, publish the verified candidate commit to a non-force local branch `refs/heads/goal-gen/candidate/<runId>` off `baseSha` (never touching `HEAD`, index, or operator working tree), alongside `candidate.patch`, `candidateCommit`, and the VS-04 bundle. |
| **D8** | Repair loop | Bounded engine-driven repair loop (`maxAttempts` `1..3` in manifest), cumulative `totalUsd` cap (`min(perActionUsd, remainingTotalUsd)`), wall-clock bound, and loop detection on repeated identical failed check signature + unchanged candidate tree OID. |
| **D9** | Protocol & consumer | Add `yellow-goal/provider-protocol/v3` (keeping v1 and v2 byte-identical), cut `goal-gen` `v0.5.0` tarball, and ship the paired `yellow-plugins` v3 consumer slice in this milestone. |
| **D10** | Out-of-scope & verifier gaming | Pure Layer-4a extraction semantics: strip all out-of-scope changes (anything outside `allowedPaths`; `.git/**` always excluded) before applying `candidate.patch` to the clean verification checkout, and record stray paths in `outOfScopeChanges` evidence only (never fail an attempt for stray tool/cache files). |
| **D11** | Auth, probe & live acceptance | Support both `subscription` and `api-key` auth (`AUTH_MODE_MISMATCH`), zero-spend `bwrap` CI fixtures (`ubuntu-latest`), gate worker-engine finalization on a human-run `bwrap` + `claude -p` probe (`TBX-02`), and run one human-run live acceptance (`TBX-07`) targeting a pinned commit of `yellow-goal` (`npm run typecheck` + targeted `vitest`). |

## Open Items Deferred to the `TBX-02` Sandbox Probe

1. Minimal `$HOME` / `~/.claude` bind-mount strategy for headless `claude -p` subscription auth inside `bwrap` (ephemeral writable `tmpfs` `$HOME` vs selective credential file mount).
2. Exact default `maxTurns`, `perActionUsd`, `actionTimeoutMs`, and `runWallClockMs` envelopes for target-bound repo tasks inside `bwrap`.
3. Whether `npm run typecheck` / `vitest` inside `bwrap` need additional tmpfs/cache mounts or env vars beyond private `/tmp` (`TMPDIR=/tmp`) and declared `roMounts` so VS-04's `preCheckTree === postCheckTree` stays clean.
