/**
 * The target-bound worker (TBX-R4, R5, R22–R25). One `run` is one sandboxed `claude -p` attempt in
 * an engine-owned detached checkout. The worker gets sandboxed `Bash` (plus the approved scoped
 * filesystem tools) only because it runs inside `SandboxAdapter.runWorker` after a passing
 * preflight; it never spawns a process itself.
 *
 * `TargetBoundWorker` is the engine's only seam for the worker: zero-spend tests inject a fake that
 * edits the checkout directly, so this module never names a test-only option.
 *
 * Starting defaults come from the TBX-02 probe (`tests/spikes/sandbox-probe-findings.md` §6):
 * `seed-credentials` home for subscription auth (only `.claude/.credentials.json`, staged into an
 * empty `--tmpfs` home), the API key in the worker env for `api-key` auth, and prompts that tell
 * the worker to run each command alone, because `Bash(<cmd> *)` allow rules do not match compound
 * commands.
 */
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { classify, classifyFailure, parseEnvelope, PROCESS_GROUP_STDOUT_MAX_BYTES } from '../executors/claude-process';
import { allowedToolNames, assertAuthModeMatchesEnv, REAL_RUN_CONTROL_NAMES, WRITE_TOOLS } from '../executors/real-run-guards';
import type { SandboxAdapter, SandboxHomeSeedFile, WorkerSandboxProfile } from '../sandbox/types';
import type { TargetBoundManifest } from '../target-bound/manifest';
import type { AgentRunFailureClass, AgentRunStatus } from '../types';

/** The sandbox `$HOME`: an empty `--tmpfs`, never the host home (TBX-R4, probe §2). */
export const TARGET_BOUND_SANDBOX_HOME = '/home/sandbox';

/** The one credential file the subscription worker needs (probe `seed-credentials`). */
export const SUBSCRIPTION_CREDENTIALS_RELATIVE = '.claude/.credentials.json';

/**
 * Engine-constant deny rules for the target-bound worker. Unlike the Layer-4a worker, `Bash` is
 * not denied here: it runs confined by the sandbox. The write-tool denies (Edit, Write, MultiEdit)
 * cover settings, MCP config, local instructions and git metadata anywhere in the checkout, and
 * network tools stay off. An allowed `Bash` command can still write those paths inside the
 * disposable checkout; that is contained because only the filtered `allowedPaths` patch leaves it.
 */
export const TARGET_BOUND_DENY_RULES: readonly string[] = [
  ...WRITE_TOOLS.flatMap((tool) =>
    REAL_RUN_CONTROL_NAMES.flatMap((name) =>
      [`./${name}`, `./${name}/**`, `./**/${name}`, `./**/${name}/**`].map((pattern) => `${tool}(${pattern})`),
    ),
  ),
  'WebFetch',
  'WebSearch',
];

/** Engine-constant config flags: project settings only, no MCP servers (same as Layer 4a). */
export const TARGET_BOUND_CONFIG_FLAGS: readonly string[] = ['--setting-sources', 'project', '--strict-mcp-config'];

export interface TargetBoundWorkerInput {
  /** 1-based attempt number. */
  readonly attemptIndex: number;
  /** The engine-owned detached checkout (mounted read-write); never the target repository. */
  readonly checkoutPath: string;
  /** The full prompt for this attempt (milestone + engine instructions + failure excerpt). */
  readonly prompt: string;
  /** `min(perActionUsd, remainingTotalUsd)` for this attempt (TBX-R23). */
  readonly maxBudgetUsd: number;
  readonly signal: AbortSignal;
}

export interface TargetBoundWorkerRun {
  readonly status: AgentRunStatus;
  readonly failureClass?: AgentRunFailureClass;
  /** Internal proof of a pre-spawn refusal. Absent when the worker may have run. */
  readonly spawned?: false;
  /** Absent when the worker reported no cost; never defaulted to 0 (AGX-R12). */
  readonly costUsd?: number;
  readonly turns?: number;
  readonly durationMs?: number;
  readonly exitCode?: number;
  readonly stderr: string;
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface TargetBoundWorker {
  run(input: TargetBoundWorkerInput): Promise<TargetBoundWorkerRun>;
}

/** Failure classes that mean no worker process was started (nothing to meter). */
export const TARGET_BOUND_NOT_SPAWNED: ReadonlySet<AgentRunFailureClass> = new Set(['auth-mode-mismatch', 'worktree-refused', 'mode-rejected']);

/** The `claude -p` argv for one attempt. The prompt goes on stdin, never into argv. */
export function buildTargetBoundWorkerArgs(manifest: TargetBoundManifest, maxBudgetUsd: number): string[] {
  const argv: string[] = [
    '-p',
    '--output-format',
    'json',
    '--permission-mode',
    manifest.permissionMode,
    '--model',
    manifest.model,
    '--max-turns',
    String(manifest.maxTurns),
    '--tools',
    allowedToolNames(manifest.allowedTools).join(','),
  ];
  for (const rule of manifest.allowedTools) argv.push('--allowedTools', rule);
  for (const rule of [...manifest.disallowedTools, ...TARGET_BOUND_DENY_RULES]) argv.push('--disallowedTools', rule);
  argv.push('--max-budget-usd', String(maxBudgetUsd), ...TARGET_BOUND_CONFIG_FLAGS);
  return argv;
}

function isRegularFile(file: string): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

export interface SandboxedClaudeWorkerOptions {
  /** The environment credentials come from (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** The `claude` executable (default `claude` on `PATH`). */
  readonly claudeBinary?: string;
}

/** Builds the sandbox profile for one attempt, or a refusal reason when credentials are missing. */
export function buildTargetBoundWorkerProfile(
  manifest: TargetBoundManifest,
  checkoutPath: string,
  env: NodeJS.ProcessEnv,
): { ok: true; profile: WorkerSandboxProfile } | { ok: false; reason: string } {
  const roMounts = manifest.roMounts.map((rel) => ({ source: path.join(manifest.targetRepository, rel), target: rel }));
  const base = { checkoutPath, roMounts, authMode: manifest.authMode, sandboxHome: TARGET_BOUND_SANDBOX_HOME } as const;
  if (manifest.authMode === 'api-key') {
    const key = env.ANTHROPIC_API_KEY;
    if (key === undefined || key === '') return { ok: false, reason: 'ANTHROPIC_API_KEY is not set for api-key auth' };
    return { ok: true, profile: { ...base, env: { ANTHROPIC_API_KEY: key } } };
  }
  const home = env.HOME;
  const source = home === undefined || home === '' ? undefined : path.join(home, SUBSCRIPTION_CREDENTIALS_RELATIVE);
  if (source === undefined || !isRegularFile(source)) {
    return { ok: false, reason: `subscription credentials (~/${SUBSCRIPTION_CREDENTIALS_RELATIVE}) not found as a regular file` };
  }
  const homeSeedFiles: SandboxHomeSeedFile[] = [{ source, relativeTarget: SUBSCRIPTION_CREDENTIALS_RELATIVE, mode: 0o600 }];
  return { ok: true, profile: { ...base, homeSeedFiles } };
}

/** The production worker: `claude -p` inside `SandboxAdapter.runWorker`. */
export function createSandboxedClaudeWorker(
  manifest: TargetBoundManifest,
  sandbox: SandboxAdapter,
  options: SandboxedClaudeWorkerOptions = {},
): TargetBoundWorker {
  const env = options.env ?? process.env;
  const command = options.claudeBinary ?? 'claude';
  return {
    async run(input: TargetBoundWorkerInput): Promise<TargetBoundWorkerRun> {
      const startedAt = new Date().toISOString();
      const refuse = (stderr: string, failureClass: AgentRunFailureClass): TargetBoundWorkerRun => ({
        status: 'failed',
        failureClass,
        spawned: false,
        stderr: `${stderr} (nothing spawned)`,
        startedAt,
        endedAt: new Date().toISOString(),
      });
      try {
        assertAuthModeMatchesEnv(manifest.authMode, env);
      } catch (err) {
        return refuse(`[worker] AUTH_MODE_MISMATCH: ${err instanceof Error ? err.message : String(err)}`, 'auth-mode-mismatch');
      }
      const built = buildTargetBoundWorkerProfile(manifest, input.checkoutPath, env);
      if (!built.ok) return refuse(`[worker] ${built.reason}`, 'auth-mode-mismatch');

      const res = await sandbox.runWorker(built.profile, {
        command,
        args: buildTargetBoundWorkerArgs(manifest, input.maxBudgetUsd),
        cwd: input.checkoutPath,
        stdin: input.prompt,
        timeoutMs: manifest.actionTimeoutMs,
        signal: input.signal,
        maxStdoutBytes: PROCESS_GROUP_STDOUT_MAX_BYTES,
      });
      const endedAt = new Date().toISOString();
      const common = { startedAt, endedAt, ...(res.exitCode === null ? {} : { exitCode: res.exitCode }) };
      if (res.processGroupSurvived) {
        return { ...common, status: 'failed', failureClass: 'worker-not-terminated', stderr: `${res.stderr}\n[worker] process group still present after SIGKILL`.trim() };
      }
      // Bwrap returns sandbox-unavailable only from its pre-spawn preflight. Keep the existing
      // wire failure class, but never suppress metering when the result also suggests execution.
      if (
        res.killReason === 'sandbox-unavailable' && res.exitCode === null && res.signal === null &&
        res.stdout === '' && !res.stdoutTruncated && !res.stderrTruncated &&
        res.spawnErrorMessage === undefined && res.sandboxErrorMessage === undefined
      ) {
        return refuse(`[worker] sandbox-unavailable: ${res.stderr}`, 'spawn-error');
      }
      switch (res.killReason) {
        case 'cancel':
          return { ...common, status: 'cancelled', failureClass: 'cancel', stderr: res.stderr };
        case 'timeout':
          return { ...common, status: 'failed', failureClass: 'timeout', stderr: `${res.stderr}\n[worker] timed out after ${manifest.actionTimeoutMs}ms`.trim() };
        case 'spawn-error':
        case 'sandbox-error':
        case 'sandbox-unavailable':
          return {
            ...common,
            status: 'failed',
            failureClass: 'spawn-error',
            stderr: `${res.stderr}\n[worker] ${res.killReason}: ${res.spawnErrorMessage ?? res.sandboxErrorMessage ?? 'unknown'}`.trim(),
          };
        default:
          break;
      }
      const envelope = res.stdoutTruncated ? null : parseEnvelope(res.stdout);
      if (envelope === null) {
        return { ...common, status: 'failed', failureClass: 'malformed-output', stderr: `${res.stderr}\n[worker] stdout was not a parseable result envelope`.trim() };
      }
      let status = classify(envelope, res.exitCode);
      let failureClass: AgentRunFailureClass | undefined = status === 'failed' ? classifyFailure(envelope) : undefined;
      let stderr = res.stderr;
      if (status === 'succeeded' && (envelope.permission_denials?.length ?? 0) > 0) {
        status = 'failed';
        failureClass = 'permission-denied';
      }
      const costUsd = typeof envelope.total_cost_usd === 'number' ? envelope.total_cost_usd : undefined;
      if (costUsd === undefined && status === 'succeeded') {
        status = 'failed';
        failureClass = 'cost-unmetered';
        stderr = `${stderr}\n[worker] cost-unmetered: result envelope has no total_cost_usd`.trim();
      }
      return {
        ...common,
        status,
        ...(failureClass === undefined ? {} : { failureClass }),
        ...(costUsd === undefined ? {} : { costUsd }),
        ...(envelope.num_turns === undefined ? {} : { turns: envelope.num_turns }),
        ...(envelope.duration_ms === undefined ? {} : { durationMs: envelope.duration_ms }),
        stderr,
      };
    },
  };
}
