---
status: accepted
date: 2026-11-28
decision-makers: KingInYellow
---

# 0022. Target-bound verified single-milestone execution (VS layer 5 / Protocol v3)

## Context and problem statement

VS layers 4a and 4b (`ADR-0020`, `ADR-0021`) proved single-use, TTY-minted, hash-bound approvals and single-attempt `claude -p` execution against scratch worktrees (`config-repair@2` and captured-base seeds), with `targetRepositoryHonored: false` and `Bash` hard-denied because `acceptEdits` + `--allowedTools` cannot confine shell commands on the host. Delivering the Verified Single-Milestone Execution product outcome (`PRD §12`, `ADR-0018`) against a real repository requires: (1) materializing an immutable `baseSha` without corrupting the operator's working checkout, (2) letting the worker run build/test feedback commands (`Bash`) and letting the verifier run `requiredChecks` offline without exposing the host or target repository, (3) supporting bounded repair across failed verification checks, and (4) publishing a reviewable verified artifact without breaking `yellow-plugins` v2 consumers (which reject `targetRepositoryHonored: true` per `AGX-R29`).

## Decision

Target-bound verified single-milestone execution (VS layer 5) extends the approval-gated model (`ADR-0020`, `ADR-0021`) with six architectural commitments (normative requirements `TBX-R1..R36` in `plans/specs/target-bound-verified-execution.md`):

1. **Isolated detached `baseSha` materialization + `SourceCanary`.** The engine materializes `target.repository` at the pinned 40-character `baseSha` into an engine-owned detached checkout in `os.tmpdir()` and captures a `SourceCanary` (`HEAD` + index digests). It never invokes `git worktree add` against `target.repository`.
2. **Pluggable `SandboxAdapter` with `bubblewrap` (`bwrap`) as the primary Linux backend (amends `ADR-0009` timing).** Rather than waiting for M2 per-run containers, target-bound runs enforce OS-level mount, PID, IPC, and UTS isolation via `bwrap`, failing closed before approval consumption if `SandboxAdapter.preflight()` cannot verify `bwrap` + user-namespace support (`SANDBOX_UNAVAILABLE`). Sandboxed `Bash` is enabled for the worker **only** behind a passing `SandboxAdapter` preflight; `bypassPermissions` remains unreachable. The independent verifier runs inside `bwrap --unshare-net` with stripped environment (zero credentials) and private `/tmp` (`TMPDIR=/tmp`).
3. **Operator-approved milestone manifest & read-only dependency mounts.** `run manifest` / `run approve` hash `targetRepository`, `baseSha`, milestone prompt, non-empty relative `allowedPaths` (forbidding `.git/**`), non-empty `requiredChecks` (`{id, command, cwd}` per `PRD FR-15` / `VS-04`), canonical `roMounts` inside `target.repository` (e.g. `goal-gen/node_modules`, kernel-mounted `MS_RDONLY` via `bwrap --ro-bind`), `maxAttempts` (`1..3`), caps, `authMode`, and canonical evidence destinations.
4. **Pure Layer-4a out-of-scope stripping + clean-checkout offline verification.** After each worker attempt, the engine extracts a filtered `candidate.patch` over `allowedPaths` only (seeding an isolated temporary `GIT_INDEX_FILE` from `baseSha` via `pinnedGit read-tree baseSha`, updating/removing only descriptor-safe `O_NOFOLLOW`/regular-file/size-checked validated entries inside `allowedPaths` via `update-index`, and generating `candidate.patch` via `pinnedGit diff --cached --binary --no-ext-diff --no-textconv baseSha` so out-of-scope edits, untouched files, and post-validation symlink swaps cannot leak) and records any stray edits in `outOfScopeChanges` evidence only (never failing an attempt for stray tool/cache writes). Verification applies `candidate.patch` onto a **separate clean checkout** of `baseSha` and executes every `requiredCheck` under `bwrap --unshare-net` and the VS-04 observer (`preCheckTree === postCheckTree`, excluding declared `roMounts` and verifying their `roMounts` provenance digest pre/post checks under `ADR-0011` host immutability).
5. **Bounded repair loop (`maxAttempts` `1..3`) & non-force local candidate branch on `verified` only.** On `verification-rejected`, the engine feeds structured check failure output into attempt `k + 1` (up to `maxAttempts`) on a fresh checkout seeded with `baseSha` + previous filtered `candidate.patch`, enforcing cumulative `totalUsd` (`min(perActionUsd, remainingTotalUsd)`), `runWallClockMs`, and loop detection (identical failure signature + unchanged candidate tree OID). `target.repository` is never mounted writable during worker or verifier execution and `SourceCanary` re-verifies `HEAD` + index digests before ref publish; **only when `outcome === 'verified'`**, the engine performs two-phase finalization: it pre-checks `refs/heads/goal-gen/candidate/<runId>` non-existence (`CANDIDATE_REF_EXISTS`), writes bundle artifacts (`manifest.json`, `candidate.patch`, evidence records) without the `COMPLETE` marker yet, publishes the verified candidate commit to `refs/heads/goal-gen/candidate/<runId>` off `baseSha` via a non-force `update-ref` with old-oid `0{40}` (failing closed as `worker-failed` / `candidate-publish-failed` with no `COMPLETE` marker if ref creation fails), and then writes the `COMPLETE` marker (rolling back the ref via `update-ref -d` if writing `COMPLETE` fails; never emitting `verified` or `candidateCommit`/`candidateBranch` in `run.summary` on failure and never modifying `HEAD`, index, or operator working tree), alongside `candidate.patch`, `candidateCommit`, and the durable VS-04 bundle.
6. **`yellow-goal/provider-protocol/v3` & paired `yellow-plugins` v3 consumer.** Target-bound real runs are exposed exclusively under `--protocol v3`, leaving Protocol v1 and Protocol v2 (`AGX-R22..R29`) byte-identical.

## Alternatives considered

- **Wait for M2 OCI/Docker containers before target-bound execution** — rejected; `bwrap` provides mount/network/PID namespace isolation on Linux with zero image build/daemon overhead and preserves host `claude` subscription auth without containerizing credentials.
- **Direct `git worktree add` on `target.repository`** — rejected; mutates `target.repository/.git/worktrees` during execution and risks leaked worktree metadata on crashes.
- **Keep worker `Bash` hard-denied on target-bound runs** — rejected; real repository milestones require the worker to run local compiler/test feedback loops within its attempt budget.
- **Online `npm ci` inside every attempt/verification checkout** — rejected; incompatible with `--unshare-net` offline verification and far slower than manifest-declared `roMounts`.
- **Emit only `candidate.patch` (never touch `target.repository` refs)** — rejected; publishing a non-force `refs/heads/goal-gen/candidate/<runId>` off `baseSha` strictly on `verified` gives the operator immediate `git diff` reviewability without mutating `HEAD` or the working tree.
- **Overload Protocol v2 for target-bound runs** — rejected; shipped `yellow-plugins` v2 consumers explicitly fail streams with `targetRepositoryHonored: true` (`AGX-R29`).

## Consequences

- 👍 Real repositories can be targeted with zero risk of corrupting the operator's `HEAD`, index, or dirty working tree, and `requiredChecks` execute offline with zero host credentials.
- 👍 Workers get compiler/test feedback via sandboxed `Bash` plus bounded repair attempts without losing VS-04 clean-checkout verification integrity.
- 👎 **Accepted risk (`ADR-0011` single-admin trust):** Inside the worker `bwrap` sandbox, sandboxed `Bash` shares the worker process's network and auth credential visibility (`ANTHROPIC_API_KEY` or mounted subscription credentials). Mitigated by single-admin local trust (`ADR-0011`), `SandboxAdapter` mount confinement, `allowedPaths`-only candidate extraction, and strictly credential-free `--unshare-net` independent verification.
- 👎 Requires Linux `bwrap` + unprivileged user namespaces on the host (`preflight()` fails closed otherwise); lockfile-mutating milestones that alter `node_modules` remain out of scope until offline bootstrap caches are added.
- 👎 Adds `provider-protocol/v3` maintenance alongside frozen v1/v2 goldens.

## Confirmation

- **CI (zero spend):** `tests/sandbox/bwrap-sandbox.test.ts` (`bwrap` confinement, `roMounts` `EROFS`, `--unshare-net` socket denial, process-group kill on `ubuntu-latest`), target-bound manifest/checkout/verifier/branch-publisher tests, `tests/real-run/target-bound-engine.test.ts` (fake-worker loop, budget, loop-stop, cleanup), v1/v2 byte-identical golden tests, and `scripts/operator-target-bound-recipe.sh` CI gate (`ADR-0019`).
- **Human gates:** `TBX-02` (`bwrap` + `claude -p` probe in `tests/spikes/sandbox-probe-findings.md` gating Shell 04) and `TBX-07` (one human-run live acceptance on a pinned `yellow-goal` commit with `acceptance reproduce`).

## Links

- PRD §11, §12 (`docs/prd.md`)
- Spec `plans/specs/target-bound-verified-execution.md` (`TBX-R1..R36`)
- Brainstorm `docs/brainstorms/2026-11-28-target-bound-verified-execution-brainstorm.md`
- Related ADRs: [[0009]], [[0010]], [[0011]], [[0014]], [[0015]], [[0017]], [[0018]], [[0019]], [[0020]], [[0021]]
