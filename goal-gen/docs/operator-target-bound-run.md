# Operator runbook — target-bound verified run (VS layer 5, Protocol v3)

> **Human operator only.** Never run steps 2 or 3 of this runbook from CI or an autonomous agent
> session. The approval step refuses without a controlling terminal by design, and step 3 spends
> real money. Nothing here ever uses `bypassPermissions`.

Decision: [ADR-0022](decisions/0022-target-bound-verified-execution.md). Spec:
[`plans/specs/target-bound-verified-execution.md`](../plans/specs/target-bound-verified-execution.md)
(`TBX-R1..R36`; Protocol v3 is `R28`–`R31`, this runbook and its CI rehearsal are `R35`). Status:
steps 1–4 are implemented and released as goal-gen `0.5.0`. Step 3 is `run --protocol v3 --executor
agx-claude-code`. CI exercises the flow only as a zero-spend
[rehearsal](#rehearsal-fake-worker-zero-spend) with an in-process fake worker; the production
command is never run there.

A target-bound run differs from the Layer-4a run in [`operator-real-run.md`](operator-real-run.md)
in one way that matters: it works on **your** repository. The worker edits a fresh detached checkout
of an immutable `baseSha`, inside `bwrap`, and a verified candidate is published as a new branch
`refs/heads/goal-gen/candidate/<approvalId>` in `target.repository`. The engine never moves your
`HEAD`, never touches your index or working tree, and never merges, pushes or deploys.

All paths are operator-supplied arguments. In the Yellow Harness workspace, put approvals, bundles
and ledgers under `runtime/`.

## Prerequisites

- Linux with `bwrap` able to create user, PID and network namespaces. On Ubuntu 24.04+ AppArmor
  restricts unprivileged user namespaces; the `bwrap` profile in
  [`operator-sandbox-probe.md`](operator-sandbox-probe.md) fixes that. A run without a working
  sandbox is refused before consumption (`SANDBOX_UNAVAILABLE`).
- The `bwrap` + `claude -p` probe (`TBX-R35`) has passed on this host
  ([`tests/spikes/sandbox-probe-findings.md`](../tests/spikes/sandbox-probe-findings.md)).
- A validated `approved-implementation` request whose `target.repository` is a local Git checkout
  (`request validate <file>`).
- An engine installed from the released `goal-gen-0.5.0.tgz` (the live acceptance run, `TBX-R36`,
  uses the release).
- Caps inside the ADR-0010 defaults. `--per-action-usd` is the cap for each attempt and
  `--total-usd` the cap for the whole repair loop; each attempt gets `min(perActionUsd,
  remaining totalUsd)`.

## 1. Render the manifest (zero spend)

```bash
goal-gen run manifest <request.json> --target-bound \
  --base-sha <40-hex commit in target.repository> \
  --prompt '<the milestone, in full>' \
  --allowed-path 'src/**' [--allowed-path <glob>…] \
  --required-check '{"id":"typecheck","command":"npm run typecheck","cwd":"goal-gen"}' \
  [--required-check '<json>'…] [--ro-mount goal-gen/node_modules …] [--max-attempts <1..3>] \
  --max-turns <n> --per-action-usd 0.5 --total-usd <usd> --auth-mode subscription \
  --allowed-tool 'Read(./**)' --allowed-tool 'Edit(./src/**)' [--allowed-tool 'Bash(npm run typecheck)'] \
  --bundle-dir runtime/bundles/<name> --spend-ledger runtime/ledgers/<name>.jsonl \
  [--model sonnet] [--action-timeout-ms <ms>] [--run-wall-clock-ms <ms>] [--expires-in-minutes <1-60>] --json
```

Prints `{ manifest, manifestHash }` and spawns nothing. Check what you are about to approve:

- `baseSha` must be a full 40-character lowercase commit SHA that exists in `target.repository`
  (`BASE_SHA_UNKNOWN`). The run never sees uncommitted work: commit first.
- `allowedPaths` are the only paths a candidate may change. Changes elsewhere are dropped from the
  candidate and listed as `outOfScopeChanges`; `.git/**` is never allowed.
- `requiredChecks` are what the offline verifier runs, inside `bwrap` with no network and no
  credentials, in a clean checkout of `baseSha` plus the candidate patch. A check that needs
  dependencies needs them as a `--ro-mount` (relative to the repository, read-only, never
  `.git`, `RO_MOUNT_INVALID` otherwise). A `vitest` check with `node_modules` mounted read-only
  needs `--configLoader runner` (`sandbox-probe-findings.md` §7).
- `maxAttempts` (default 1, at most 3) bounds the repair loop.
- `--bundle-dir` and `--spend-ledger` follow the same rules as the Layer-4a runbook: each must not
  exist yet, its parent must be yours and not group- or world-writable, and neither may sit
  inside `target.repository`.

## 2. Approve at a terminal

```bash
goal-gen run approve <same flags as step 1> --out runtime/approvals/<name>.json
```

The engine shows the request, `targetRepository`, `baseSha`, `maxAttempts`, `allowedPaths`,
`requiredChecks`, `roMounts`, the caps and the full milestone prompt on your terminal and asks you
to type a fresh challenge. On a match it writes a single-use `yellow-goal/run-approval/v1` record
wrapping the `yellow-goal/target-bound-manifest/v1`. It expires after `--expires-in-minutes`
(default and maximum 60). Never run this step from, or on behalf of, an agent session.

## 3. Run

```bash
goal-gen run <request.json> --protocol v3 --executor agx-claude-code \
  <same flags as step 1> --approval runtime/approvals/<name>.json
```

Real spend. Pass exactly the flags you approved; the manifest is recomputed from them and must hash
to the approved one. `--yes`/`-y`, `--stub-scenario`, `--timeout-ms`, `--allow-guardrail-override`
and `--profile` are usage errors (exit 2), and so is `--executor claude-code` under v3: the legacy
executor is never reachable from Protocol v3. Target-bound flags under v1 or v2 are usage errors
too. Discovery: `goal-gen capabilities --json --protocol v3` lists `supportedProtocols` (v1, v2,
v3) and `run.target-bound`; bare `capabilities --json` and `--protocol v2` are unchanged.

stdout is a run-event/v1 JSON Lines stream, and only after the approval is consumed:

| Event | When | Payload |
|---|---|---|
| `run.start` | once, right after consumption | `protocolVersion` (v3), `executor` `agx-claude-code`, `simulation: false`, `targetRepository`, `targetRepositoryHonored: true`, `baseSha`, `maxAttempts`, `approvalId`, `manifestHash`, `roMounts`, `caps` |
| `run.spend` | once per metered worker attempt | `approvalId`, `attemptIndex`, `costUsd` (or `null`), `turns`, `durationMs`, `exitClass` |
| `run.summary` | once, terminal | common: `outcome`, `approvalId`, `manifestHash`, `targetRepositoryHonored: true`, `baseSha`, `totalCostUsd`, `attempts` (per attempt: `attemptIndex`, `accepted`, `reasons`, `candidatePatchBytes`, `outOfScopeChangesCount`). `verified`: `bundleDir`, `candidateCommit`, `candidateBranch`, `outOfScopeChanges`. `verification-rejected`: `bundleDir`, `reasons`, `stopReason` (`max-attempts` · `loop-detected` · `budget-exhausted`), `outOfScopeChanges`. `worker-failed`: `reason`, `attemptIndex`, `evidence`; no bundle and no candidate |

`outOfScopeChanges` carries at most 200 paths; `outOfScopeChangesCount` is the full count and
`outOfScopeChangesTruncated: true` marks a cut list. A refused invocation emits **no events**: stdout
stays empty and stderr carries one `{"error":{"code","message","approvalId"?}}` line. Exit codes:
`0` verified (awaiting you, never accepted); `1` refusal, `worker-failed` (`RUN_WORKER_FAILED`),
`verification-rejected` (`RUN_VERIFICATION_REJECTED`) or a broken stdout
(`RUN_STDOUT_TRANSPORT_FAILED`); `2` usage.

**Version boundary.** Released 0.5.0 caps paths by count only. Large diagnostics can break
stdout, and some post-verification refusals lack an ID. The proposed next release also budgets
the serialized summary including LF. It marks shortened reason lists with a final
`[truncated: N reasons omitted]` string and oversized worker evidence with a truncation message.
Use the complete bundle for all paths and decisions. An oversized mandatory envelope still fails
the transport. Refusals include the ID only after approval validation. These changes require a
new release before consumers can rely on them. No new payload keys or protocol IDs are required.

Before consumption the engine refuses, in this order: `MANIFEST_INVALID` → the approval checks
(`APPROVAL_*`) → `AUTH_MODE_MISMATCH` → `SANDBOX_UNAVAILABLE` / `TOOLS_UNCONFINED` →
`BASE_SHA_UNKNOWN` → `RO_MOUNT_INVALID` → `EVIDENCE_DESTINATION_REFUSED` → `RUN_CANCELLED`. A
refusal leaves the approval unspent (except `APPROVAL_CONSUMED`). Then it consumes the approval,
reserves the evidence destinations, and records a canary of your `HEAD` and index. For each attempt
it takes a fresh detached checkout of `baseSha` (plus the previous attempt's filtered patch), runs
the worker inside `bwrap`, appends one ledger line, filters the changes to `allowedPaths`, and
judges them in a clean offline checkout. A rejected attempt is retried with the failure excerpt
until `maxAttempts`, the `totalUsd` budget, or two identical failures (`loop-detected`) stop it.

On `verified` only, the engine writes the bundle without its `COMPLETE` marker, creates
`refs/heads/goal-gen/candidate/<approvalId>` off `baseSha` (non-force; `CANDIDATE_REF_EXISTS` if the
name is taken), and then writes `COMPLETE`. On a handled failure after publication, the engine
attempts to roll back its own ref and reports `worker-failed`. A hard stop can leave a ref
without `COMPLETE` or a summary. If your `HEAD` or index changed during the run, the outcome is
`worker-failed` (`source-mutated`), never `verified`.

From consumption on, SIGHUP, SIGINT and SIGTERM stop the attempt (`worker-failed`, `cancel`) instead
of killing the engine. Normal cleanup removes temporary checkouts and reservation sentinels.

## 4. Inspect, reproduce and decide

```bash
git -C <target.repository> log --stat <baseSha>..goal-gen/candidate/<approvalId>
goal-gen acceptance reproduce <bundleDir> --approval runtime/approvals/<name>.json --json
```

Run `reproduce` in a fresh process. It replays the bundle's candidate patch on `baseSha` in a clean
offline checkout and must reproduce the engine's decision (`decision.accepted: true` for a
`verified` run). It refuses a bundle without `COMPLETE` (`BUNDLE_INCOMPLETE`). If a `roMount` changed
since the run, it says so; `--allow-ro-mount-drift` replays anyway and records the drift.

### Interrupted publication and recovery

A candidate branch alone proves nothing about finalization. Use the original approval and its
approved bundle and ledger paths. The ref suffix is the **approval ID**. The event envelope has
a separate `runId`. Before considering the diff, check all of the following.

1. Match the approved repository, `approvalId`, `manifestHash` and `baseSha` to `run.start` and
   `<bundleDir>/manifest.json`. Match each ledger entry to `run.spend` by `approvalId` and
   `attemptIndex`, checking `costUsd`, `turns`, `durationMs` and `exitClass` (null cost is unknown).
   Check the exact ref name against `candidateBranch` in the bundle and summary.
   In the approved repository, `git symbolic-ref -q <full-ref>` must indicate a direct ref
   (exit 1). Use `git show-ref --verify --hash <full-ref>` and `git show -s --format='%P %T' <oid>`
   to match `candidateCommit`, the single parent `baseSha` and `candidateTree`.
2. Require a clean process exit, a terminal `verified` summary with matching commit and ref,
   a valid `COMPLETE` marker, an accepted bundle decision, and fresh step 4 replay with matching
   identity, accepted decision and no mount drift. Inspect `git diff <baseSha>..<oid>` against
   `allowedPaths`. Only a human can accept the candidate.
3. If the stream was interrupted, the ref moved, replay says `BUNDLE_INCOMPLETE`, or any check
   disagrees, stop. Preserve the ref, original approval, events, stderr, ledger, bundle artifacts
   and any reservation sentinels for inspection. Never manufacture a marker, reset consumption
   or retry with that approval. Confirm the original run has stopped. A retry needs a fresh
   approval and unused evidence paths. Leave any ref disposal to the operator after rechecking
   the exact direct ref, expected OID and worktree use. Never force-delete by branch name alone.

## Rehearsal (fake worker, zero spend)

CI proves this runbook end to end without a real `claude`: `bash scripts/operator-target-bound-recipe.sh`
(`npm run test:operator-recipe:target-bound`) extracts the `recipe:`-marked fences below and runs
them from `goal-gen/` against the test-only harness. The harness mints approvals through the
injected-terminal seam (CI never runs `run approve`) and swaps in an in-process fake worker that
edits the engine's checkout and never spawns anything. Everything else is production: the v3 argv
parser, the target-bound engine, and the real `BwrapSandboxAdapter` confining the verifier, so the
rehearsal needs a working `bwrap`. `REH` is a scratch directory you own that is not group- or
world-writable. `harness` is the test-only wrapper (the script defines it read-only; by hand, define
it first):

```bash
harness() { node node_modules/tsx/dist/cli.mjs tests/harness/real-run-harness.ts "$@"; }
```

The setup builds a disposable target repository: `src/app.ts` holds `v = 1`, and the required check
`check.mjs` passes only when it holds `v = 2`.

<!-- recipe:tb-setup -->
```bash
T="$REH/target"
mkdir -p "$T/src"
printf 'export const v = 1;\n' > "$T/src/app.ts"
cat > "$T/check.mjs" <<'JS'
import { readFileSync } from 'node:fs';
const src = readFileSync('src/app.ts', 'utf8');
if (!src.includes('v = 2;')) { console.error('expected v = 2, got: ' + src); process.exit(1); }
console.log('ok');
JS
git -C "$T" init -q
git -C "$T" add .
git -C "$T" -c user.name=rehearsal -c user.email=rehearsal@invalid commit -q -m base
BASE="$(git -C "$T" rev-parse HEAD)"
cat > "$REH/request.json" <<JSON
{"schemaVersion":"yellow-goal/request/v1","requestId":"req-tbx-rehearsal-001","target":{"repository":"$T","ref":"main"},"intent":{"goal":"Rehearse the target-bound run with the fake worker."},"mode":"approved-implementation","pack":"repository-goal-packet@1","orchestration":{"permissionProfile":"implement","orchestrationProfile":"claude-fable-opus-sonnet@1"},"constraints":{"readOnlyTarget":false,"allowTargetEdits":true}}
JSON
"$BIN" request validate "$REH/request.json" > "$REH/validate.json"
CHECK="{\"id\":\"value\",\"command\":\"$NODE_BIN check.mjs\",\"cwd\":\".\"}"
FLAGS=(--target-bound --base-sha "$BASE" --prompt 'Set v to 2 in src/app.ts.'
  --allowed-path 'src/**' --required-check "$CHECK" --max-attempts 3
  --model sonnet --max-turns 8 --per-action-usd 0.5 --total-usd 1.5 --auth-mode subscription
  --allowed-tool 'Read(./**)' --allowed-tool 'Edit(./src/**)')
"$BIN" run manifest "$REH/request.json" "${FLAGS[@]}" \
  --bundle-dir "$REH/b-render" --spend-ledger "$REH/l-render.jsonl" --json > "$REH/manifest.json"
```

Each rehearsal run mints a fresh approval (it is bound to the run's own evidence paths), then runs
the production v3 argv through the harness. `--record` appends one line per fake-worker attempt.
The first run repairs: attempt 1 writes `v = 3`, the verifier rejects it, and attempt 2 writes
`v = 2`.

<!-- recipe:tb-repair-verified -->
```bash
RUNFLAGS=("${FLAGS[@]}" --bundle-dir "$REH/b-repair" --spend-ledger "$REH/l-repair.jsonl")
harness --mode mint-approval "$REH/request.json" "${RUNFLAGS[@]}" --out "$REH/a-repair.json" > "$REH/mint-repair.json"
rc=0
harness --mode protocol-v3 "$REH/request.json" --protocol v3 --executor agx-claude-code \
  "${RUNFLAGS[@]}" --approval "$REH/a-repair.json" \
  --scenario repair --record "$REH/worker.jsonl" --state-dir "$REH/state" \
  > "$REH/out-repair.jsonl" 2> "$REH/err-repair.txt" || rc=$?
echo "$rc" > "$REH/exit-repair"
```

The loop stop: the worker writes `v = 3` every time, so the second identical failure stops the run
before its third attempt.

<!-- recipe:tb-loop-stop -->
```bash
RUNFLAGS=("${FLAGS[@]}" --bundle-dir "$REH/b-loop" --spend-ledger "$REH/l-loop.jsonl")
harness --mode mint-approval "$REH/request.json" "${RUNFLAGS[@]}" --out "$REH/a-loop.json" > "$REH/mint-loop.json"
rc=0
harness --mode protocol-v3 "$REH/request.json" --protocol v3 --executor agx-claude-code \
  "${RUNFLAGS[@]}" --approval "$REH/a-loop.json" \
  --scenario loop --record "$REH/worker.jsonl" --state-dir "$REH/state" \
  > "$REH/out-loop.jsonl" 2> "$REH/err-loop.txt" || rc=$?
echo "$rc" > "$REH/exit-loop"
```

A failed worker ends the run with no bundle and no candidate branch:

<!-- recipe:tb-worker-failed -->
```bash
RUNFLAGS=("${FLAGS[@]}" --bundle-dir "$REH/b-failed" --spend-ledger "$REH/l-failed.jsonl")
harness --mode mint-approval "$REH/request.json" "${RUNFLAGS[@]}" --out "$REH/a-failed.json" > "$REH/mint-failed.json"
rc=0
harness --mode protocol-v3 "$REH/request.json" --protocol v3 --executor agx-claude-code \
  "${RUNFLAGS[@]}" --approval "$REH/a-failed.json" \
  --scenario worker-failed --record "$REH/worker.jsonl" --state-dir "$REH/state" \
  > "$REH/out-failed.jsonl" 2> "$REH/err-failed.txt" || rc=$?
echo "$rc" > "$REH/exit-failed"
```

A spent approval is refused with no events and no further worker attempt, even from the same flags:

<!-- recipe:tb-reused-approval -->
```bash
RUNFLAGS=("${FLAGS[@]}" --bundle-dir "$REH/b-repair" --spend-ledger "$REH/l-repair.jsonl")
rc=0
harness --mode protocol-v3 "$REH/request.json" --protocol v3 --executor agx-claude-code \
  "${RUNFLAGS[@]}" --approval "$REH/a-repair.json" \
  --scenario success --record "$REH/worker.jsonl" --state-dir "$REH/state" \
  > "$REH/out-reused.jsonl" 2> "$REH/err-reused.txt" || rc=$?
echo "$rc" > "$REH/exit-reused"
```

Finally, inspect the candidate branch and reproduce the verified bundle in a fresh process (step 4):

<!-- recipe:tb-reproduce -->
```bash
BRANCH="$(jq -r 'select(.type == "run.summary") | .payload.candidateBranch' "$REH/out-repair.jsonl")"
git -C "$T" diff --name-only "$BASE" "$BRANCH" > "$REH/candidate-files.txt"
"$BIN" acceptance reproduce "$REH/b-repair" --approval "$REH/a-repair.json" --json > "$REH/reproduce.json"
```
