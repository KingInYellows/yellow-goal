# Spec: Target-Bound Verified Single-Milestone Execution (VS Layer 5 / Protocol v3)

Status: approved by the operator 2026-11-28 (`GOAL-65` milestone plan); shells 00–06 and Slice 0 `GOAL-15` shipped (engine `v0.5.0`, consumer yellow-plugins #2026) and are archived in `plans/complete/`; only shell 07 (`GOAL-73`, the human live acceptance) is open.
Date: 2026-11-28. Owner: Yellow Goal (engine) with Yellow Plugins (consumer).
Decision: [ADR-0022](../../docs/decisions/0022-target-bound-verified-execution.md) (extending [ADR-0020](../../docs/decisions/0020-approval-gated-real-execution.md), [ADR-0021](../../docs/decisions/0021-fresh-approval-challenge-and-no-state-dir.md), and [ADR-0009](../../docs/decisions/0009-worktree-isolation.md) sandbox timing).
Source brainstorm: [`docs/brainstorms/2026-11-28-target-bound-verified-execution-brainstorm.md`](../../docs/brainstorms/2026-11-28-target-bound-verified-execution-brainstorm.md) (decisions D1–D11).

> **Requirement IDs.** Inside this spec requirements are bare `R1..R36` so `/flow:decompose` can
> trace them. **Outside this spec, cite them as `TBX-R<n>`** (target-bound execution) — never bare —
> so they cannot be confused with `AGX-R<n>` (`approval-gated-real-execution.md`) or M1 backend
> `R1..R35`. IDs are stable: obsolete requirements are tombstoned, never renumbered.

> **Human-control constraint.** This spec authorizes design and zero-spend code only. Every
> spend-incurring step (the `bwrap` + `claude -p` probe, R35; the target-bound live acceptance run,
> R36; and the parallel Layer-4a live acceptance `AGX-R35`) is executed only by a human operator at a
> controlling terminal, never by CI or an autonomous agent session. `bypassPermissions` is
> unreachable from anything this spec adds.

## Linear Tracking

| Item | Linear ID | Scope |
|---|---|---|
| Milestone Epic | `GOAL-65` | Target-Bound Verified Single-Milestone Execution (VS Layer 5 / Protocol v3) |
| Slice 0 (existing debt) | `GOAL-15` | Split real-run mode out of dual-mode `ClaudeCodeExecutor` |
| Shell 00 | `GOAL-66` | Docs: `ADR-0022`, `TBX` spec (`R1..R36`), shells `00`–`07`, PRD/VS updates |
| Shell 01 | `GOAL-67` | `SandboxAdapter` & `BwrapSandboxAdapter` + zero-spend CI `bwrap` fixtures |
| Shell 02 | `GOAL-68` | Human gate: `bwrap` + `claude -p` confinement & auth probe |
| Shell 03 | `GOAL-69` | Target-bound manifest, detached `baseSha` checkout, offline verifier, branch publisher |
| Shell 04 | `GOAL-70` | `target-bound-engine.ts` + bounded repair loop (`maxAttempts` 1..3) + fake-worker suite |
| Shell 05 | `GOAL-71` | `provider-protocol/v3`, operator runbook/CI recipe, `goal-gen` `v0.5.0` release |
| Shell 06 | `GOAL-72` | `yellow-plugins` v3 consumer (`0.5.0` pin, validators, user-only command) |
| Shell 07 | `GOAL-73` | Human gate: target-bound live acceptance on a pinned `yellow-goal` commit |

## Overview

VS layers 4a and 4b (`approval-gated-real-execution.md`) proved TTY-minted, single-use, hash-bound approvals, evidence-destination reservations, and `agx-claude-code` execution against scratch worktrees (`config-repair@2` and captured-base seeds) with `targetRepositoryHonored: false` and `Bash` hard-denied. What remains to deliver the Verified Single-Milestone Execution product outcome (`PRD §12`, `ADR-0018`, VS layer 1) against a real repository is **VS layer 5**:

1. Materialize an immutable `baseSha` of `target.repository` in an isolated engine-owned checkout without touching the operator's working tree or `.git/worktrees`, with `HEAD`/index integrity verified via `SourceCanary` and `target.repository` never mounted writable into worker or verifier sandboxes.
2. Confine both the worker (with sandboxed `Bash` enabled for compiler/test loops) and the independent offline verifier (`--unshare-net`, zero credentials) behind a pluggable `SandboxAdapter` backed on Linux by `bubblewrap` (`bwrap`).
3. Bind milestone prompt, `baseSha`, `allowedPaths`, `requiredChecks` (`{id, command, cwd}`), read-only dependency mounts (`roMounts`), and `maxAttempts` (`1..3`) into a deterministic `manifestHash` approved by a human at a TTY.
4. Strip out-of-scope residue (`candidate.patch` over `allowedPaths` only), judge each attempt in a separate clean verification checkout via VS-04, support bounded repair attempts within `totalUsd`, and **only on `verified`** publish a non-force local candidate branch (`refs/heads/goal-gen/candidate/<runId>`) off `baseSha`.
5. Expose target-bound runs exclusively over `yellow-goal/provider-protocol/v3` (keeping v1 and v2 byte-identical) and ship the paired `yellow-plugins` v3 consumer.

## Users

- **Operator** (single local admin, `ADR-0011` trust model): renders and approves target-bound manifests at a terminal, supervises probes and live runs, inspects `goal-gen/candidate/<runId>`, and runs fresh-process `acceptance reproduce` before accepting.
- **Host session / consumer** (`yellow-plugins`): displays manifests and starts already-approved v3 runs; cannot mint or widen approvals.
- **CI**: verifies `bwrap` confinement, checkout/verifier isolation, bounded repair loop, and Protocol v3 runbook rehearsal with zero `claude` spend.

## Evidence and Scope

Verified against `yellow-goal` `main` (`54c21dd`, `goal-gen` `0.4.0`):

| Fact | Evidence |
|---|---|
| Layer-4a engine hardcodes scratch worktrees and `targetRepositoryHonored: false` | `backend/src/real-run/real-run-engine.ts:97-104`, `backend/src/cli/provider-run-v2-real.ts:61,71` |
| Read-only Git object reads + `SourceCanary` exist for committed-source capture | `backend/src/cli/committed-source-git.ts:9-49` |
| `ClaudeCodeExecutor` currently branches on `this.realRun` (tracked as `GOAL-15`) | `backend/src/executors/claude-code-executor.ts` |
| Shipped `yellow-plugins` v2 consumer rejects `targetRepositoryHonored: true` | `plans/specs/approval-gated-real-execution.md` (`AGX-R29`) |
| `ADR-0010` ceilings: `MAX_BUDGET_USD=20`, `ACTION_TIMEOUT_MS=600000`, `RUN_WALL_CLOCK_MS=3600000` | `backend/src/orchestrator/guardrails.ts` |
| Current WSL2 host has `docker`, lacks `bwrap` (`apt install bubblewrap` / `ubuntu-latest` CI package needed) | Host check `2026-11-28` |

**Out of scope:** automatic merge, push, PR creation, publish, or deploy; lockfile-mutating milestones or online/offline `npm ci` bootstrap caches; retiring legacy `--executor claude-code` (deferred until after target-bound lands); M1 HTTP/SSE API & React dashboard (`m1-backend-api-persistence-controls.md`); M2 multi-executor routing & parallelism; M3 pgvector memory.

## Requirements

### Prerequisite & Executor Separation

- **R1.** Before the target-bound engine is wired (Shell 04), real-run execution shall be extracted out of the dual-mode `ClaudeCodeExecutor` into a dedicated `Executor` implementation (`GOAL-15`) with no `realRun` mode branches remaining in legacy `ClaudeCodeExecutor`, while keeping `bypassPermissions` unreachable from real-run paths.
  - Note: Shell 06 (`AGX-R35` Layer-4a live acceptance) proceeds in parallel as a separate human gate; legacy `--executor claude-code` retirement remains deferred until after target-bound execution lands.

### SandboxAdapter & `bwrap` Backend

- **R2.** The engine shall define a pluggable `SandboxAdapter` interface (`backend/src/sandbox/`) exposing `preflight()`, `runWorker(...)`, and `runVerifier(...)` so OS isolation backends are swappable without altering engine orchestration.
- **R3.** The primary Linux backend (`BwrapSandboxAdapter`) shall implement `SandboxAdapter` using `bubblewrap` (`bwrap`). `preflight()` shall verify `bwrap` availability and unprivileged user-namespace support with a trivial probe command and fail closed with `SANDBOX_UNAVAILABLE` plus actionable host diagnostics (e.g. missing `bubblewrap`, AppArmor userns restriction, or LXC nesting config) before any approval is consumed.
- **R4.** Under `runWorker(...)`, `bwrap` shall mount host toolchain paths read-only, manifest-declared `roMounts` read-only (`--ro-bind`), the isolated `baseSha` checkout read-write (`--bind`), a private writable `/tmp` (`--tmpfs /tmp`), and unshare PID, IPC, and UTS namespaces (`--unshare-pid --unshare-ipc --unshare-uts`), using the minimal `$HOME`/`.claude` credential strategy established by the R35 probe.
- **R5.** Sandboxed worker `Bash` (plus scoped filesystem tools) shall be enabled for target-bound real runs **only** behind a passing `SandboxAdapter.preflight()`, never on host-unconfined runs and never with `bypassPermissions`.
- **R6.** Under `runVerifier(...)`, `bwrap` shall enforce `--unshare-net` (zero network), a stripped environment containing zero Anthropic/API/host credentials, read-only `roMounts` (`--ro-bind`), the clean verification checkout read-write (`--bind`), and a private writable `/tmp` (`--tmpfs /tmp`, `TMPDIR=/tmp`).
- **R7.** Both `runWorker(...)` and `runVerifier(...)` shall place the sandboxed child in its own process group and enforce action/check timeouts and `AbortSignal` cancellations with `SIGTERM → SIGKILL` escalation across the entire process group. After reaping the sandbox leader, cleanup shall signal only identity-verified processes. An incomplete process inspection that persists through the bounded teardown wait shall report `processGroupSurvived` and fail the sandbox operation, including a preflight probe. A confirmed exit or a reused group ID alone does not count as survival.

### Target-Bound Manifest & Approval

- **R8.** A target-bound manifest (`yellow-goal/target-bound-manifest/v1`, or additive fields clearly discriminated from Layer-4a scratch manifests) shall be rendered offline (`run manifest`, zero spawn, deterministic `manifestHash`) and include: `engineVersion`, `protocolId` (`v3`), `targetRepository`, validated 40-char `baseSha`, full milestone prompt text and SHA-256 prompt digest, non-empty relative `allowedPaths` (forbidding `.git/**`), non-empty `requiredChecks` (`{id, command, cwd}` tuples per PRD FR-15 / VS-04), canonical `roMounts` inside `target.repository`, `maxAttempts` (`1..3`), `model`, `permissionMode` (`acceptEdits`), `allowedTools`/`disallowedTools`, `maxTurns`, caps (`perActionUsd <= totalUsd <= ADR-0010 MAX_BUDGET_USD`), timeouts (`<= ADR-0010`), `authMode` (`subscription | api-key`), `expiresInMinutes` (`1..60`), and canonical `evidence` destinations (`bundleDir`, `spendLedgerPath`).
- **R9.** `run manifest` and pre-consumption validation shall reject missing/ambiguous/unknown `baseSha` (`BASE_SHA_UNKNOWN`) via read-only Git object lookup (`committed-source-git` pattern) and reject non-existent, symlink-escaping, `.git`-overlapping, or out-of-repo `roMounts` (`RO_MOUNT_INVALID`).
- **R10.** `run approve` shall display all target-bound fields (including `targetRepository`, `baseSha`, full uncapped terminal-sanitized milestone prompt text and prompt digest, `allowedPaths`, `requiredChecks`, `roMounts`, `maxAttempts`, caps, and `evidence`) on `/dev/tty` (note: `displayText` in `terminal-challenge.ts` currently truncates at 500 chars, so `R10` requires full uncapped terminal-sanitized milestone prompt text and sanitized manifest prompt rendering on `/dev/tty` without 500-char truncation) and mint an approval record only after the operator types a fresh random per-ceremony challenge (`ADR-0021`). Non-TTY invocations fail with `APPROVAL_TTY_REQUIRED`.
- **R11.** Before consuming an approval, a target-bound run shall recompute the manifest from actual invocation flags and verify in order: approval validity/hash/engine/expiry (`APPROVAL_*`), `AUTH_MODE_MISMATCH` (`AGX-R13`), `SandboxAdapter.preflight()` (`SANDBOX_UNAVAILABLE`), `baseSha` + `roMounts` validity (`BASE_SHA_UNKNOWN`, `RO_MOUNT_INVALID`), evidence destinations (`EVIDENCE_DESTINATION_REFUSED`, `AGX-R8a`), and pre-consumption `AbortSignal` (`RUN_CANCELLED`).
- **R12.** Approval consumption shall remain single-use via atomic marker creation under `$XDG_STATE_HOME/yellow-goal/consumed/` with **no `--state-dir` CLI flag** in production (`ADR-0021`), followed by exclusive creation of `<destination>.goal-gen-reserved` sentinels through held parent descriptors (`AGX-R8a`).
- **R13.** `bypassPermissions` shall be unrepresentable in the target-bound manifest schema and unreachable from the target-bound engine (verified by unit and static regression tests).

### Isolated Checkout, Candidate Extraction & Offline Verification

- **R14.** For each worker attempt, the engine shall materialize `target.repository` at `baseSha` into a fresh engine-owned detached checkout in `os.tmpdir()` (e.g. `git archive` / local detached clone with `GIT_ENV` isolated), never invoking `git worktree add` against `target.repository`.
- **R15.** The engine shall capture a `SourceCanary` (`HEAD` + index digests of `target.repository`) immediately after consumption and re-verify it after worker/verification completion (before any candidate branch write), failing closed if `target.repository` `HEAD` or index was mutated out-of-band during execution or verification (`SourceCanary` hashes `.git/HEAD` and `.git/index` so an operator's dirty working tree at rest is preserved; worker/verifier isolation against working-tree writes is enforced by not mounting `target.repository` writable in `bwrap`).
- **R16.** After each worker attempt exits, the engine shall extract changes relative to `baseSha` restricted strictly to `allowedPaths` (never `.git/**`) by seeding an engine-owned isolated temporary `GIT_INDEX_FILE` from `baseSha` via `pinnedGit read-tree baseSha`, enumerating tracked changes and untracked files within `allowedPaths`, updating or removing only descriptor-safe (`O_NOFOLLOW`/regular-file/size-checked) validated entries inside `allowedPaths` via `update-index` (never mutating `target.repository` and never staging out-of-scope or `.git/**` paths), and generating `candidate.patch` via `pinnedGit diff --cached --binary --no-ext-diff --no-textconv baseSha` against that `read-tree`-seeded isolated index (using `--cached` + `read-tree baseSha` so out-of-scope working-tree edits, untouched files, and post-validation symlink swaps cannot leak), and record all modified/untracked files outside `allowedPaths` by path list in `outOfScopeChanges`.
- **R17.** Pure Layer-4a extraction semantics shall apply to out-of-scope residue: out-of-scope files (such as compiler/test caches or stray writes) are stripped from `candidate.patch` and recorded in `outOfScopeChanges` evidence only; they shall never by themselves fail an attempt or reach the clean verification checkout.
- **R18.** Independent verification shall materialize a **separate clean checkout** of `baseSha` in `os.tmpdir()`, apply `candidate.patch` cleanly (failing closed as `verification-rejected` if patch apply fails), create a deterministic candidate commit OID in that isolated repo, and run every approved `requiredCheck` inside `bwrap --unshare-net` (`R6`) under the VS-04 observer (`preCheckTree === postCheckTree`).
- **R19.** The VS-04 observer tree snapshot and post-check mutation detector shall exclude kernel `MS_RDONLY` manifest-declared `roMounts` mountpoints (after verifying those mountpoints match `roMounts` and were read-only) so declared dependencies do not trigger false untracked-path or tree-mutation blocks, while any leftover mutation in writable repo paths still produces `blocked` per VS-04. Under the single-admin host precondition (`ADR-0011`: host processes must not mutate declared `roMounts` during verification), the verifier shall also capture a deterministic `roMounts` provenance digest before the first check and recheck it after the final check, failing closed as `blocked` if host-side `roMounts` content changed mid-verification.
- **R20.** The engine shall write a durable acceptance bundle through held parent descriptors containing `approvalId`, `manifestHash`, `baseSha`, `allowedPaths`, `roMounts` (paths + provenance digest), `requiredChecks`, `requiredChecksDigest`, `candidate.patch`, candidate tree/commit OIDs, `candidateBranch` (recorded strictly as the intended target ref name when verification passed), per-attempt VS-04 evidence records, and `outOfScopeChanges`.
- **R21.** `acceptance reproduce <bundleDir> --approval <approvalPath>` shall replay target-bound bundles in a fresh process: it shall validate the approval record and recompute `manifestHash` and `requiredChecksDigest` against the supplied approval, verify the bundle's `manifestHash`, `baseSha`, `allowedPaths`, `roMounts`, and `requiredChecks` match that trusted approval (failing closed on mismatch so tampered bundle policy cannot weaken checks), verify `candidate.patch` touches only `allowedPaths`, verify live `roMounts` against `RO_MOUNT_INVALID` and the recorded provenance digest (failing closed on drift unless an explicit operator override flag is set), check out `baseSha`, apply `candidate.patch`, and re-run the approved `requiredChecks` inside `bwrap --unshare-net` (`R6`). No engine verb shall mark a candidate accepted (`verified` means awaiting human review).

### Bounded Repair Loop & Local Candidate Branch Publish

- **R22.** The target-bound engine shall execute an attempt loop `attempt = 1 .. maxAttempts` (`1 <= maxAttempts <= 3`). On `attempt > 1`, the engine shall materialize a fresh checkout of `baseSha` seeded with the previous attempt's filtered `candidate.patch` (stripping any prior out-of-scope residue) and inject a structured failure excerpt from the failed `requiredChecks` into the worker prompt.
- **R23.** Across the loop, the engine shall enforce cumulative `totalUsd` (passing `min(perActionUsd, remainingTotalUsd)` as `--max-budget-usd` per attempt) and `runWallClockMs` measured from consumption. If remaining budget or wall-clock reaches zero before starting a subsequent attempt, the run terminates without spawning another worker.
- **R24.** Each worker spawn shall emit one `run.spend` event and append one spend-ledger entry recording `approvalId`, `attemptIndex`, `model`, `costUsd`, `turns`, `durationMs`, and `exitClass`.
  - R29 counts metered attempts. A failed sandbox preflight at worker launch (`sandbox-unavailable`) with no evidence of a spawn ends the consumed run as `worker-failed` / `spawn-error` without a spend event or ledger row for that attempt. If a worker may have started, meter it and record unknown cost as `null`. The summary's `totalCostUsd` is the subtotal of known costs.
  - Keep the exclusively created ledger descriptor open through the attempt loop and check close before publication. Before appending, verify that the approved name through the held parent still names that same regular file. Close the ledger on every terminal path.
- **R25.** Any `worker-failed` outcome (`cost-unmetered`, `budget`, `max-turns`, `wall-clock`, `cancel`, `permission-denied`, `error-result`, `evidence-destination-refused`, `candidate-publish-failed`) shall terminate the run immediately with **no** further repair attempts and **no** candidate branch creation.
- **R26.** Loop detection: if two consecutive `verification-rejected` attempts produce the same failed check signature (failed check ids + normalized status/exit signature) **and** an unchanged filtered candidate tree OID (or consecutive empty/no-op patches after a failure), the engine shall stop early as `verification-rejected` with loop-detection evidence rather than burning remaining `maxAttempts`.
- **R27.** **Only when `outcome === 'verified'`** and `SourceCanary` (`R15`) confirms `target.repository` `HEAD` and index remained unmodified, the engine shall execute two-phase finalization: (1) pre-check that `refs/heads/goal-gen/candidate/<runId>` does not exist (`CANDIDATE_REF_EXISTS`), (2) write durable bundle artifacts (`manifest.json`, `candidate.patch`, evidence records) via held parent descriptors **without** the `COMPLETE` marker yet (recording `candidateBranch` strictly as the intended target ref name; failing closed as `worker-failed` / `evidence-destination-refused` with zero ref publish and no `COMPLETE` marker if artifact write fails), (3) publish the verified candidate commit to `target.repository` at `refs/heads/goal-gen/candidate/<runId>` off `baseSha` via a non-force ref update with old-oid `0{40}` (if ref creation fails—e.g., `CANDIDATE_REF_EXISTS` or ref-update I/O error—failing closed as `worker-failed` / `candidate-publish-failed` while leaving no `COMPLETE` marker so `acceptance reproduce` rejects it as `BUNDLE_INCOMPLETE`), and (4) write the `COMPLETE` marker (if writing `COMPLETE` fails after ref creation, rolling back the ref via compare-and-delete `update-ref -d <ref> <candidateCommit>` and failing closed as `worker-failed` / `evidence-destination-refused`). On any publish/evidence failure, the engine shall never emit `verified` or `candidateCommit`/`candidateBranch` in `run.summary`, never modify `HEAD`, the index, or the operator's working tree, and never merge, push, publish, or deploy. Every temporary checkout and reservation sentinel shall be cleaned up on every terminal path.

### Provider Protocol v3 & Release

- **R28.** The engine shall add `yellow-goal/provider-protocol/v3` as an additive superset. `capabilities --json --protocol v3` shall advertise `supportedProtocols` (including v1, v2, v3) and `run.target-bound`. Bare `capabilities --json` (v1), `--protocol v2` capabilities, and all v1/v2 stub and Layer-4a outputs shall remain byte-identical.
- **R29.** Under `--protocol v3 --executor agx-claude-code`, `run.start` shall emit `protocolVersion` (v3), `executor: 'agx-claude-code'`, `simulation: false`, `targetRepository`, `targetRepositoryHonored: true`, `baseSha`, `maxAttempts`, `approvalId`, `manifestHash`, `roMounts`, and `caps`; each attempt emits `run.spend` (`attemptIndex`, `costUsd`, `turns`, `durationMs`, `exitClass`); `run.summary` emits `outcome` (`verified | verification-rejected | worker-failed`), `bundleDir` (when verification ran), `outOfScopeChanges`, and — on `verified` only — `candidateCommit` and `candidateBranch`.
- **R30.** Protocol v3 real runs shall reject `--yes` (usage error) and reject legacy `--executor claude-code` without spawning (`AGX-R26` parity).
- **R31.** The engine version carrying Protocol v3 shall be released as `goal-gen` `v0.5.0` through `.github/workflows/release.yml` (`goal-gen-0.5.0.tgz` verified SHA-256) before any `yellow-plugins` consumer pins it.

#### R11 and R29 clarifications for the next engine release

A refusal produces one stderr error and no events, worker or new consumption marker.
Include the verified `approvalId` for subsequent refusals and for an already consumed valid
record (AGX-R6). Never copy an ID from an unread or invalid record.

Measure the serialized UTF-8 envelope including LF (PP-09, 1 MiB). Preserve identity,
outcome, every attempt verdict, stop/failure reason, accounting and applicable bundle and
candidate fields. Sample whole diagnostic strings deterministically. Indicate omitted paths
with the existing count and truncation flag, omitted reasons with a counted string in each
affected list, and oversized failure evidence with an explicit message. The durable bundle
retains the full diagnostics. If even the required fields cannot fit, fail the transport once
without emitting an invalid or misleading summary. A candidate ref alone never proves R27
completed. The branch suffix is the approval ID, distinct from the event envelope's run ID.

### Consumer v3 (`yellow-plugins`)

- **R32.** `yellow-plugins` shall pin the released `goal-gen` `0.5.0` tarball with a passing compatibility gate while keeping existing v1/v2 stub and Layer-4a commands unchanged.
- **R33.** `yellow-plugins` shall add Protocol v3 capability and stream validators accepting `targetRepositoryHonored: true`, `baseSha`, `maxAttempts`, multi-attempt `run.spend`, and `verified` `candidateCommit`/`candidateBranch`, while rejecting streams missing `approvalId`, reporting `simulation: true`, or reporting `verified` without `candidateCommit`/`candidateBranch`/`bundleDir`.
- **R34.** `yellow-plugins` shall provide a user-only target-bound command (`disable-model-invocation: true`) that displays the engine-rendered manifest (`baseSha`, `allowedPaths`, `requiredChecks`, `roMounts`, `maxAttempts`), forwards an operator-supplied `--approval` path, never passes `--yes`, cannot mint approvals, and uses fake-engine tests only.

### Testing, Probe & Live Acceptance

- **R35.** CI shall remain 100% zero-spend (`claude` never spawned). It shall run: (a) `bwrap` confinement and `--unshare-net` fixture tests (`ubuntu-latest` with `bubblewrap`), (b) disposable-repo checkout/verifier/branch-publisher tests, (c) fake-worker repair-loop & budget/loop-stop tests, and (d) `scripts/operator-target-bound-recipe.sh` driving `docs/operator-target-bound-run.md` against the test harness. Before Shell 04 finalizes, a human operator shall run the `bwrap` + `claude -p` probe (`docs/operator-sandbox-probe.md`, `tests/spikes/sandbox-probe.ts`) for both `subscription` and `api-key` auth and record findings in `tests/spikes/sandbox-probe-findings.md`.
- **R36.** A human operator shall run one live target-bound acceptance on the released `0.5.0` engine targeting a pinned commit of `yellow-goal` (`requiredChecks`: `npm run typecheck` + targeted `vitest`; `roMounts`: `goal-gen/node_modules`), inspect `goal-gen/candidate/<runId>`, replay `acceptance reproduce <bundleDir> --approval <approvalPath>` in a fresh process, and record the approval metadata, ledger, bundle, `reproduce` result, and measured cost in a docs PR.

## Design

### Components and Ownership

| Component | Repo | Covers |
|---|---|---|
| Real-run executor split (`GOAL-15`) | goal | R1 |
| `SandboxAdapter` & `BwrapSandboxAdapter` + CI fixtures | goal | R2–R7, R35 |
| Human-run `bwrap` + `claude -p` probe (`TBX-02`) | operator / goal | R35 |
| Target-bound manifest, `run approve` display, pre-spawn checks | goal | R8–R13 |
| Detached `baseSha` checkout, `SourceCanary`, patch extractor, offline verifier, `reproduce`, local branch publisher | goal | R14–R21 |
| `target-bound-engine.ts` + bounded repair loop + fake-worker suite | goal | R22–R27, R35 |
| `provider-protocol/v3`, runbook, CI rehearsal, `v0.5.0` release | goal | R28–R31, R35 |
| Pin `0.5.0`, v3 validators, user-only target-bound command | plugins | R32–R34 |
| Live target-bound acceptance on `yellow-goal` (`TBX-07`) | operator | R36 |

### Key Flows

1. **Approve (zero spend):** `run manifest` validates `target.repository`, `baseSha`, `allowedPaths`, `requiredChecks`, `roMounts`, `maxAttempts`, caps, and canonical evidence destinations → deterministic `manifestHash`. `run approve --out <path>` renders the full target-bound manifest on `/dev/tty` and mints the approval after fresh challenge confirmation (`ADR-0021`).
2. **Pre-consumption checks → Consume & Reserve:** recompute manifest → verify approval (`R11`) → `AUTH_MODE_MISMATCH` → `SandboxAdapter.preflight()` → `baseSha` + `roMounts` checks → evidence destinations → `AbortSignal` → consume approval marker → emit `run.start` → reserve destination sentinels → capture `SourceCanary`.
3. **Attempt loop (`1..maxAttempts`):** detached checkout of `baseSha` (+ prior filtered `candidate.patch` on attempt `> 1`) → `runWorker` inside `bwrap` (sandboxed `Bash` + scoped FS tools, budget `min(perActionUsd, remainingTotalUsd)`) → `run.spend` + ledger → extract filtered `candidate.patch` + `outOfScopeChanges` → clean verification checkout of `baseSha` + `candidate.patch` → `runVerifier` inside `bwrap --unshare-net` (VS-04 observer excluding `roMounts`) → on `accepted`, break to publish; on `rejected`, check loop detector / remaining budget & attempts and continue or terminate `verification-rejected`.
4. **Publish & Finalize (two-phase):** verify `SourceCanary` (`HEAD` + index) unchanged → **on `verified`**, pre-check `refs/heads/goal-gen/candidate/<runId>` non-existence (`CANDIDATE_REF_EXISTS`; failing closed as `worker-failed` / `candidate-publish-failed`) → write bundle artifacts (`manifest.json`, `candidate.patch`, evidence records) via held parent descriptors **without** the `COMPLETE` marker yet (recording `candidateBranch` strictly as the intended target ref name when verification passed; fail closed as `worker-failed` / `evidence-destination-refused` with zero ref publish and no `COMPLETE` marker if artifact write fails) → **on `verified` only**, publish `refs/heads/goal-gen/candidate/<runId>` off `baseSha` via non-force `update-ref` with old-oid `0{40}` (if ref creation fails—e.g., concurrent `CANDIDATE_REF_EXISTS` or ref-update I/O error—fail closed as `worker-failed` / `candidate-publish-failed` with no `COMPLETE` marker so `acceptance reproduce` rejects it as `BUNDLE_INCOMPLETE`, and never emit `verified` or `candidateCommit`/`candidateBranch` in `run.summary`) → write the `COMPLETE` marker (if writing `COMPLETE` fails after ref creation, roll back the ref via compare-and-delete `update-ref -d <ref> <candidateCommit>` and fail closed as `worker-failed` / `evidence-destination-refused`) → emit `run.summary` → clean up temp checkouts and sentinels.
5. **Accept (human):** operator inspects `git diff <baseSha>..goal-gen/candidate/<runId>` and runs `acceptance reproduce <bundleDir> --approval <approvalPath>` in a fresh process (`bwrap --unshare-net`).

### Acceptance Matrix

| Row | Requirements | Proof |
|---|---|---|
| A1 | R1 | `ClaudeCodeExecutor` has zero `realRun` branches; static `bypassPermissions` guard passes |
| A2 | R2–R7, R35 | CI `bwrap` fixtures prove `preflight()` fail-closed, secret-read denial, outside-write denial, `roMounts` `EROFS`, `--unshare-net` socket denial, process-group SIGKILL |
| A3 | R8–R13 | Manifest determinism, TTY-only approval, `BASE_SHA_UNKNOWN`, `RO_MOUNT_INVALID`, `SANDBOX_UNAVAILABLE`, `bypassPermissions` unreachable |
| A4 | R14–R21 | Disposable-repo tests: `SourceCanary` detection, pure Layer-4a out-of-scope stripping, including unstaged newly created allowed files, clean-checkout offline check mutation → `blocked`, `roMounts` unflagged, non-force candidate branch leaves `HEAD`/index/worktree untouched, fresh-process `reproduce` |
| A5 | R22–R27, R35 | Fake-worker suite: single-attempt `verified`, reject→repair→`verified`, identical-failure loop stop, cumulative `totalUsd` cap, cancel/wall-clock cleanup, zero candidate branch on failure |
| A6 | R28–R31, R35 | v1/v2 goldens byte-identical; v3 capabilities & stream tests; `operator-target-bound-recipe.sh` green in CI; `v0.5.0` tarball install smoke |
| A7 | R32–R34 | `yellow-plugins` compat gate on `0.5.0`, v3 stream validators, user-only command, fake-engine tests |
| A8 | R35, R36 | Human-run `TBX-02` probe findings PR; human-run `TBX-07` live acceptance docs PR on pinned `yellow-goal` commit |

### Open Questions (deferred to `TBX-02` probe)

- Minimal `$HOME`/`.claude` mount topology inside `bwrap` for headless `subscription` auth.
- Default target-bound `maxTurns`, `perActionUsd`, `actionTimeoutMs`, and `runWallClockMs` tuned from probe measurements.
- Any extra read-only system/cache paths or `TMPDIR` settings needed for `npm run typecheck` and `vitest` inside `bwrap --unshare-net` without triggering VS-04 mutation false positives.
