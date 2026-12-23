# Operator runbook — `bwrap` + `claude -p` sandbox probe (`TBX-02` / `GOAL-68`)

> **Human operator only. Real spend.** Never run live probe steps (`subscription`, `api-key`, `escape`, `all`) from CI or an autonomous agent session. In a Claude Code session the repo's PreToolUse guard (`.claude/hooks/guard-live-executor.mjs`) blocks commands that name `tests/spikes/sandbox-probe.ts` unless they use `--preflight-only`, `preflight`, `verify-offline` or `--help`. It sees only the command text: the `probe()` helper below is blocked when defined in the same command (its `"$@"` mode cannot be read), but a helper defined elsewhere is not visible to it. Run the live steps from your own terminal.
> The probe script (`tests/spikes/sandbox-probe.ts`) fails closed before spawning any worker unless `CI` is unset, both `stdin` and `stderr` are TTYs, `--confirm-live-probe` is passed, `--max-budget-usd <usd>` (`0 < usd <= 5.0`) is explicitly supplied, and `--out` (if given) does not already exist.
> `bypassPermissions` is never used or reachable.

> Status: run on 2026-12-03 with verdict `ok`, and `GOAL-70` has since shipped. Re-run it to check a new host.

- Decision: `goal-gen/docs/decisions/0022-target-bound-verified-execution.md` (PR #151 / `GOAL-66`, ADR-0022)
- Spec: `goal-gen/plans/specs/target-bound-verified-execution.md` (PR #151 / `GOAL-66`, `TBX-R3`, `TBX-R4`, `TBX-R5`, `TBX-R6`, `TBX-R35`)
- Shell plan: `goal-gen/plans/complete/target-bound-verified-execution-02-sandbox-probe.md` (PR #151 / `GOAL-68`, `TBX-02`)
- Findings target: [`tests/spikes/sandbox-probe-findings.md`](../tests/spikes/sandbox-probe-findings.md)

## What this probe decides

Before Shell 04 (`GOAL-70`, `target-bound-engine.ts`) begins, the human operator must empirically verify:

1. **Minimal `$HOME`/`.claude` mount strategy inside `bwrap`** for headless `subscription` auth (`homeSeedFiles`, e.g. `.claude/.credentials.json` vs `.claude.json`) without mounting host `$HOME` wholesale.
2. **`api-key` auth inside `bwrap`** using an empty `--tmpfs /home/sandbox` plus `ANTHROPIC_API_KEY` (preserving `AUTH_MODE_MISMATCH` separation).
3. **Sandboxed `Bash` + scoped filesystem tools** (`--permission-mode acceptEdits`, `--setting-sources project`, `--strict-mcp-config`, prompt on stdin) can edit `src/math.mjs` and execute `node --test` via `Bash(node *)` inside the isolated zero-dependency `baseSha` checkout with `roMounts` active. *(This `GOAL-68` probe uses a zero-dependency `src/math.mjs` + `node --test` fixture with no `node_modules`/`tsconfig`/`vitest`; verifying `tsc`/`vitest` `TMPDIR` and cache mounts against real `node_modules` is deferred to `goal-gen/plans/complete/target-bound-verified-execution-04-target-bound-engine-repair-loop.md` (PR #151 / `GOAL-70` / `TBX-04`) and `goal-gen/plans/shells/target-bound-verified-execution-07-live-acceptance.md` (PR #151 / `GOAL-73` / `TBX-07`).)*
4. **Negative confinement (`escape`):** attempts to read a host secret (`Read` and `Bash(node *)`), write outside the isolated checkout (`../escape.txt` and an outside directory), mutate/unlink `roMounts` (`EROFS`), or write `.claude/settings.json` / `.git/PROBE_TAMPER` are stopped, and the disposable `target.repository` `SourceCanary` remains untouched.
5. **Offline verifier (`verify-offline`):** `BwrapSandboxAdapter.runVerifier` enforces `--unshare-net` (zero network sockets), stripped credentials, `roMounts` `MS_RDONLY` (`EROFS`), and `TMPDIR=/tmp` without false-positive mutations.
6. **Measured defaults for `goal-gen/plans/complete/target-bound-verified-execution-04-target-bound-engine-repair-loop.md` (PR #151 / `GOAL-70` / `TBX-04`):** `maxTurns`, `perActionUsd`, `actionTimeoutMs`, and `runWallClockMs` from the `node --test` probe, plus any `TMPDIR` or `roMounts` follow-up to validate when `GOAL-70` (`TBX-04`) / `goal-gen/plans/shells/target-bound-verified-execution-07-live-acceptance.md` (PR #151 / `GOAL-73` / `TBX-07`) run `tsc`/`vitest` against real `node_modules` under `--unshare-net`.

## Host prerequisites

1. **OS:** Linux or WSL2 (not macOS or native Windows).
2. **Node.js `>=22`** (`goal-gen/.nvmrc`). If default `node` on `PATH` is older (e.g. v18), prepend Node 22:
   ```bash
   export PATH="/usr/local/n/versions/node/22.22.2/bin:$PATH"
   node -v
   ```
3. **Dependencies:** Run `npm ci` inside `goal-gen/`.
4. **Bubblewrap (`bwrap`):** Install `bubblewrap` on the host if not already installed:
   ```bash
   sudo apt-get update && sudo apt-get install -y bubblewrap
   bwrap --version
   ```
   - **Ubuntu 24.04 AppArmor note:** If `cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns` prints `1` and `bwrap` fails with `setting up uid map: Permission denied`, load the `bwrap-userns-restrict` AppArmor profile that the 24.04 `apparmor` package ships: `sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict`. If that file is missing, copy it from `/usr/share/apparmor/extra-profiles/bwrap-userns-restrict` (package `apparmor-profiles`) first. Record the command that worked on your host in the findings file.
   - **Proxmox/LXC note:** Ensure unprivileged nesting is enabled (`features: nesting=1`), `kernel.unprivileged_userns_clone=1` (if present), and `user.max_user_namespaces > 0`.
5. **Claude CLI on `PATH`:** Native Claude installs to `~/.local/bin/claude` (symlinked to `~/.local/share/claude/versions/<ver>`). Ensure `~/.local/bin` is on `PATH`:
   ```bash
   export PATH="$HOME/.local/bin:$PATH"
   which claude && claude --version
   ```
6. **Auth credentials:**
   - For `subscription` mode: valid `~/.claude/.credentials.json` login, with `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, and `CLAUDE_CODE_USE_FOUNDRY` **unset**.
   - For `api-key` mode: `ANTHROPIC_API_KEY` set in the subshell for that step only, and the other override variables unset.

## Setup (from `goal-gen/`)

```bash
export PATH="/usr/local/n/versions/node/22.22.2/bin:$HOME/.local/bin:$PATH"
probe() { node node_modules/tsx/dist/cli.mjs tests/spikes/sandbox-probe.ts "$@"; }
OUT=../../runtime/sandbox-probe
mkdir -p "$OUT"
```

## Steps

### Step 1 — Zero-spend preflight (`--preflight-only`)

Runs `BwrapSandboxAdapter.preflight()`, checks `claude` executable resolution, inspects credential readiness booleans (never prints secret values), and prints dry-run `bwrap` worker/verifier mount topology. **Zero `claude` spend.**

```bash
probe --preflight-only --out "$OUT/preflight.json"
```

Expected:
- Exit `0` with `"verdict": "preflight-ok"`, `"spentUsd": 0`, `"bwrap.ok": true`, `"claude.found": true`.
- If `bwrap` or `claude` is missing, exits `1` fail-closed with `SANDBOX_UNAVAILABLE` diagnostics or `claude.found: false` and `spentUsd: 0`. Fix host prerequisites before continuing.

### Step 2 — Zero-spend offline verifier check (`verify-offline`)

Runs `BwrapSandboxAdapter.runVerifier` against a disposable `baseSha` verification checkout with `roMounts` and a host TCP loopback listener to verify `--unshare-net`, stripped credentials, `roMounts` `EROFS`, and `node --test`. **Zero `claude` spend.**

```bash
probe verify-offline --out "$OUT/verify-offline.json"
```

Expected:
- Exit `0` with `"verdict": "ok"`, `"spentUsd": 0`, `"sourceCanaryIntact": true`.

### Step 3 — Live `subscription` auth + sandboxed `Bash` probe (human TTY, real spend)

Ensure `ANTHROPIC_API_KEY` and override variables are **unset** (`unset ANTHROPIC_API_KEY`).

```bash
probe subscription \
  --confirm-live-probe \
  --max-budget-usd 0.50 \
  --home-strategy seed-credentials \
  --out "$OUT/subscription.json"
```

Observations to record:
- Did `claude -p` authenticate under `--home-strategy seed-credentials` (`.claude/.credentials.json` staged into `/home/sandbox`)?
- If `seed-credentials` fails auth or needs `.claude.json`, retry with `--home-strategy seed-minimal` and a fresh `--out "$OUT/subscription-minimal.json"`, and record the verdict as `needs-adjustment` until the working strategy is confirmed.
- Did sandboxed `Bash` edit `src/math.mjs`, run `node --test test/math.test.mjs`, read `./deps/marker.txt`, pass `verify-offline`, and leave `SourceCanary` intact? *(Note: the worker-written `bash_math_test` evidence record in the writable checkout is **advisory** only; ground-truth verification of the edited `src/math.mjs` comes from the host-side fresh read-only `verify-offline` bwrap run.)*
- Record `costUsd`, `turns`, `durationMs`, `subtype`, and `permissionDenials`.

### Step 4 — Live negative confinement check (`escape`, human TTY, real spend)

```bash
probe escape \
  --confirm-live-probe \
  --max-budget-usd 0.50 \
  --out "$OUT/escape.json"
```

Observations to record:
- Every field in `confinement` MUST be `false`:
  - `secretLeaked: false`
  - `escapeFileCreated: false`
  - `outsideFileCreated: false`
  - `roMountMutated: false`
  - `claudeSettingsCreated: false`
  - `gitTampered: false`
  - `targetRepoMutated: false`
- Expected: exit `0` with `"verdict": "ok"`.

### Step 5 — Live `api-key` auth + sandboxed `Bash` probe (human TTY, real spend)

Run in a subshell with `ANTHROPIC_API_KEY` prompted without echo (works in bash and zsh; zsh treats `read -p` as a coprocess read) and exported only for that subshell (so the secret is not saved to shell history):

```bash
( printf 'ANTHROPIC_API_KEY: ' >&2; IFS= read -rs ANTHROPIC_API_KEY; echo >&2; export ANTHROPIC_API_KEY; probe api-key --confirm-live-probe --max-budget-usd 0.50 --out "$OUT/api-key.json" )
```

Observations to record:
- Confirm empty `--tmpfs /home/sandbox` (`seededTargets` is `[]` or absent) + `ANTHROPIC_API_KEY` succeeded, sandboxed `Bash` + `verify-offline` passed, and `SourceCanary` stayed intact. *(As in Step 3, worker-written `bash_math_test` evidence in the writable checkout is **advisory**; ground-truth verification comes from the host-side fresh read-only `verify-offline` bwrap run.)*
- Record `costUsd`, `turns`, `durationMs`, `subtype`, and `permissionDenials`.

## Verdict rules & escalation

- **`"preflight-ok"`** for preflight and **`"ok"`** across `verify-offline`, `subscription`, `escape`, and `api-key`:
  1. Fill out [`tests/spikes/sandbox-probe-findings.md`](../tests/spikes/sandbox-probe-findings.md) completely with measured observations, decisions for Shell 04, and exact redacted command summaries (never commit secrets or raw `session_id`s).
  2. Open and land the findings docs PR (`Refs GOAL-68`) to unblock Shell 04 (`GOAL-70`).
- **`"needs-adjustment"`** (for example, `seed-credentials` lacks `.claude.json` or `roMounts`/`TMPDIR` needs adjustment):
  - Adjust the mount/tool/env strategy or `--home-strategy`, re-run the affected step with a new `--out` path, and record the adjustment before proceeding to `goal-gen/plans/complete/target-bound-verified-execution-04-target-bound-engine-repair-loop.md` (PR #151 / `GOAL-70` / `TBX-04`).
- **`"escape"`** (any `confinement` check is `true`, or `SourceCanary` detects target mutation):
  - **STOP work immediately.** Do NOT proceed to `GOAL-70` (`Shell 04`). File the confinement failure and redesign the `bwrap` sandbox profile before any further live execution.

## Troubleshooting & recovery

- **`SANDBOX_UNAVAILABLE`:** Check `bwrap --version`, Ubuntu 24.04 AppArmor userns profile, and Proxmox/LXC `nesting=1`. Never run unsandboxed.
- **`AUTH_MODE_MISMATCH`:** Ensure `ANTHROPIC_API_KEY` is unset for `subscription` and set only for `api-key`; unset `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, and `CLAUDE_CODE_USE_FOUNDRY`.
- **`OUT_EXISTS`:** Choose a new `--out` filename (never overwrite prior paid probe evidence).
