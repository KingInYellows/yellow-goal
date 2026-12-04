#!/usr/bin/env bash
# Execute the documented rehearsal fences from docs/operator-target-bound-run.md against the
# test-only harness (TBX-R35d, ADR-0019). Zero spend: no real `claude` (the harness swaps in an
# in-process fake worker), no `run approve` (the harness mints approvals through the injected-
# terminal seam), and no production `goal-gen run --protocol v3`. The verifier runs inside the
# production BwrapSandboxAdapter, so this needs a working `bwrap` (CI installs it first).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNBOOK="$ROOT/docs/operator-target-bound-run.md"
test -f "$RUNBOOK"
command -v jq >/dev/null
command -v git >/dev/null
command -v bwrap >/dev/null || { echo "operator-target-bound-recipe: bwrap is required (apt-get install bubblewrap)" >&2; exit 1; }
cd "$ROOT"

# A host credential or provider override would trip AUTH_MODE_MISMATCH in the harness.
for name in $(compgen -e); do
  case "$name" in ANTHROPIC_* | CLAUDE_CODE_*) unset "$name" ;; esac
done

extract_recipe() {
  local name="$1"
  awk -v name="$name" '
    index($0, "<!-- recipe:" name " -->") { found = 1; next }
    found && /^```bash/ { grab = 1; next }
    grab && /^```/ { exit }
    grab { print }
  ' "$RUNBOOK"
}

run_recipe() {
  local name="$1"
  local body
  body="$(extract_recipe "$name")"
  if [ -z "$body" ]; then
    echo "missing runbook recipe: $name" >&2
    return 1
  fi
  # TBX-R35: a fence may drive only the harness and the non-spending verbs. Defense in depth (the
  # real fence is that `harness` is read-only and the sandboxed HOME carries no credentials). Join
  # continuation lines and strip quoting so `"run"`, `--executor=claude-code` and `${BIN}` match.
  local flat
  flat="$(printf '%s\n' "$body" | sed -e ':a' -e '/\\$/{N;s/\\\n[[:space:]]*/ /;ba' -e '}' | tr -d "\"'{}" | tr '=' ' ')"
  if printf '%s\n' "$flat" | grep -Eq 'run +approve|executor +claude-code|npm|tsx|cli\.mjs|bin/goal-gen|PATH|workerCommand|CLAUDE_|ANTHROPIC_|\(\)|function |alias |goal-gen +run|BIN +run +[^m]|BIN +run +m[^a]'; then
    echo "recipe $name invokes a forbidden command, redefines the harness, or sets a worker/credential" >&2
    return 1
  fi
  # `agx-claude-code` may appear only on a command that goes through the harness.
  if printf '%s\n' "$flat" | grep 'agx-claude-code' | grep -v 'harness --mode protocol-v3'; then
    echo "recipe $name names agx-claude-code outside the harness" >&2
    return 1
  fi
  eval "$body"
}

harness() { node "$ROOT/node_modules/tsx/dist/cli.mjs" "$ROOT/tests/harness/real-run-harness.ts" "$@"; }
readonly -f harness

REH="$(mktemp -d)"
cleanup() { rm -rf -- "$REH"; }
trap cleanup EXIT
chmod 700 "$REH"
export REH
mkdir "$REH/home"
export HOME="$REH/home"
# The fences call "$BIN" for the non-spending verbs (`request validate`, `run manifest`,
# `acceptance reproduce`). Default: this checkout's bin shim (override BIN to rehearse an install).
BIN="${BIN:-$ROOT/bin/goal-gen.mjs}"
test -x "$BIN"
export BIN
# The required check runs inside bwrap, so it names node by absolute path.
NODE_BIN="$(command -v node)"
export NODE_BIN

run_recipe tb-setup
run_recipe tb-repair-verified
run_recipe tb-loop-stop
run_recipe tb-worker-failed
run_recipe tb-reused-approval
run_recipe tb-reproduce

types() { jq -r '.type' "$1" | paste -sd, -; }
summary() { jq -c 'select(.type == "run.summary") | .payload' "$1"; }
start() { jq -c 'select(.type == "run.start") | .payload' "$1"; }
errcode() { jq -r '.error.code' "$1"; }
worker_runs() { grep -c . "$REH/worker.jsonl"; }
T="$REH/target"
BASE="$(git -C "$T" rev-parse HEAD)"

# The manifest renders offline as a target-bound manifest on the base commit.
test "$(jq -r .manifest.schemaVersion "$REH/manifest.json")" = "yellow-goal/target-bound-manifest/v1"
test "$(jq -r .manifest.baseSha "$REH/manifest.json")" = "$BASE"

# repair → verified: exit 0, two attempts, the candidate branch, a COMPLETE bundle, two ledger lines.
test "$(cat "$REH/exit-repair")" = 0
test ! -s "$REH/err-repair.txt"
test "$(types "$REH/out-repair.jsonl")" = "run.start,run.spend,run.spend,run.summary"
test "$(start "$REH/out-repair.jsonl" | jq -r .protocolVersion)" = "yellow-goal/provider-protocol/v3"
test "$(start "$REH/out-repair.jsonl" | jq -r .targetRepositoryHonored)" = true
test "$(start "$REH/out-repair.jsonl" | jq -r .simulation)" = false
test "$(start "$REH/out-repair.jsonl" | jq -r .baseSha)" = "$BASE"
test "$(start "$REH/out-repair.jsonl" | jq -r .maxAttempts)" = 3
test "$(jq -r 'select(.type == "run.spend") | .payload.attemptIndex' "$REH/out-repair.jsonl" | paste -sd, -)" = "1,2"
test "$(summary "$REH/out-repair.jsonl" | jq -r .outcome)" = verified
APPROVAL_ID="$(jq -r .approvalId "$REH/mint-repair.json")"
test "$(start "$REH/out-repair.jsonl" | jq -r .approvalId)" = "$APPROVAL_ID"
test "$(summary "$REH/out-repair.jsonl" | jq -r .candidateBranch)" = "refs/heads/goal-gen/candidate/$APPROVAL_ID"
test "$(summary "$REH/out-repair.jsonl" | jq -r .candidateCommit)" = "$(git -C "$T" rev-parse "refs/heads/goal-gen/candidate/$APPROVAL_ID")"
test -f "$REH/b-repair/COMPLETE"
test "$(grep -c . "$REH/l-repair.jsonl")" = 2
test "$(cat "$REH/candidate-files.txt")" = "src/app.ts"
# The operator's checkout never moved: HEAD is still the base and the tree is clean.
test "$(git -C "$T" rev-parse HEAD)" = "$BASE"
test -z "$(git -C "$T" status --porcelain)"

# loop stop: verification-rejected after two identical failures, a bundle, no candidate.
test "$(cat "$REH/exit-loop")" = 1
test "$(types "$REH/out-loop.jsonl")" = "run.start,run.spend,run.spend,run.summary"
test "$(summary "$REH/out-loop.jsonl" | jq -r .outcome)" = verification-rejected
test "$(summary "$REH/out-loop.jsonl" | jq -r .stopReason)" = loop-detected
test "$(summary "$REH/out-loop.jsonl" | jq 'has("candidateCommit") or has("candidateBranch")')" = false
test -f "$REH/b-loop/COMPLETE"
test "$(errcode "$REH/err-loop.txt")" = RUN_VERIFICATION_REJECTED
test -z "$(git -C "$T" for-each-ref "refs/heads/goal-gen/candidate/$(jq -r .approvalId "$REH/mint-loop.json")")"

# worker failed: worker-failed, spend recorded, no bundle, no candidate.
test "$(cat "$REH/exit-failed")" = 1
test "$(types "$REH/out-failed.jsonl")" = "run.start,run.spend,run.summary"
test "$(summary "$REH/out-failed.jsonl" | jq -r .outcome)" = worker-failed
test "$(summary "$REH/out-failed.jsonl" | jq 'has("bundleDir") or has("candidateCommit")')" = false
test ! -e "$REH/b-failed"
test "$(grep -c . "$REH/l-failed.jsonl")" = 1
test "$(errcode "$REH/err-failed.txt")" = RUN_WORKER_FAILED

# reused approval: refused with zero stdout bytes and no extra worker attempt (2 + 2 + 1 above).
test "$(cat "$REH/exit-reused")" = 1
test ! -s "$REH/out-reused.jsonl"
test "$(errcode "$REH/err-reused.txt")" = APPROVAL_CONSUMED
test "$(worker_runs)" = 5

# Only the verified run left a candidate branch.
test "$(git -C "$T" for-each-ref --format='%(refname)' refs/heads/goal-gen/ | grep -c .)" = 1

# step 4: the verified bundle reproduces in a fresh process.
test "$(jq -r .decision.accepted "$REH/reproduce.json")" = true

echo "operator-target-bound-recipe: rehearsal fences (fake worker, real bwrap verifier, zero spend) passed"
