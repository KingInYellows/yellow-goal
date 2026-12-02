/**
 * Dedicated approval-gated real-run executor adapter (ADR-0020, TBX-R1 / GOAL-15).
 *
 * Built only by `createRealRunExecutor` (`real-run-executor.ts`): mode fixed to `acceptEdits`,
 * prompt on stdin, `--tools` limited to the approved filesystem tools, engine deny rules and
 * pinned config, pre-spawn refusals, process-group containment, and every failure classified
 * (`AgentRun.failureClass`).
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { RunApprovalError } from '../cli/errors';
import { ACTION_TIMEOUT_MS, DEFAULT_EXECUTOR_MODEL, DEFAULT_NOISE_FILTER_PATHS, MAX_BUDGET_USD } from '../orchestrator/guardrails';
import type { Action, ExecutorKind } from '../planner/types';
import type { AgentRun, AgentRunFailureClass, AgentRunStatus, Executor, RunContext } from '../types';
import {
  activityOracle,
  classify,
  DEFAULT_MAX_TURNS,
  DEFAULT_WORKER_COMMAND,
  parseEnvelope,
  PROCESS_GROUP_STDOUT_MAX_BYTES,
  type ResultEnvelope,
  spawnClaude,
  type WorkerCommand,
} from './claude-process';
import {
  allowedToolNames,
  assertAuthModeMatchesEnv,
  assertFilesystemToolsConfined,
  REAL_RUN_CONTROL_NAMES,
  resolveRealRunPermissionMode,
  type RealRunAuthMode,
  type RealRunPermissionMode,
  WRITE_TOOLS,
} from './real-run-guards';
import { type GitResult, pinnedGit } from './worktree';

export type { WorkerCommand } from './claude-process';

export interface AgxClaudeCodeExecutorOptions {
  /** Claude model alias passed via `--model` (default from guardrails). */
  model?: string;
  /** Per-action timeout in ms (default `ACTION_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Activity-oracle noise filter (default from guardrails). */
  noiseFilterPaths?: readonly string[];
  /** `--max-turns` cap (default 10). */
  maxTurns?: number;
  /**
   * Approved `--permission-mode` (default `acceptEdits`). Resolved through
   * `resolveRealRunPermissionMode`, which admits only `acceptEdits` and throws on anything else.
   */
  permissionMode?: RealRunPermissionMode;
  /** The worker process (default `claude`). Constructor-only by design (AGX-R15). */
  workerCommand?: WorkerCommand;
  /** `--allowedTools`, one rule per flag; must pass `assertFilesystemToolsConfined` (AGX-R11). */
  allowedTools: readonly string[];
  /** `--disallowedTools`, one rule per flag. */
  disallowedTools: readonly string[];
  /** `--max-budget-usd`: the manifest's per-action cap, `0 < cap <= MAX_BUDGET_USD` (AGX-R12). */
  maxBudgetUsd: number;
  /** Must match the worker environment's credential (AGX-R13). */
  authMode: RealRunAuthMode;
}

/**
 * Engine-constant real-run flags, covered by the manifest's `engineVersion`. The worker loads only
 * project settings — the scratch worktree is seeded with profile base files and has none — and no
 * MCP servers, so the operator's user settings, plugins, hooks and MCP servers cannot widen the
 * approved allowlist (operator decision, 2026-09-29; to be verified headless by the AGX-R34 probe).
 */
export const REAL_RUN_CONFIG_FLAGS: readonly string[] = ['--setting-sources', 'project', '--strict-mcp-config'];

/**
 * Engine-constant deny rules, emitted after the approved `--disallowedTools`; a deny rule beats both
 * acceptEdits and any allow rule. Project settings are the only settings a real-run worker loads,
 * so it must never write them, MCP config or git metadata — at the worktree root or nested, since
 * Claude Code discovers `.claude/` (skills, commands) in subdirectories too. `--tools` already
 * removes the command-running and network tools; denying them too is a second layer.
 */
export const REAL_RUN_DENY_RULES: readonly string[] = [
  ...WRITE_TOOLS.flatMap((tool) =>
    REAL_RUN_CONTROL_NAMES.flatMap((name) =>
      [`./${name}`, `./${name}/**`, `./**/${name}`, `./**/${name}/**`].map((pattern) => `${tool}(${pattern})`),
    ),
  ),
  'Bash',
  'WebFetch',
  'WebSearch',
];

/**
 * Control paths that must not exist before a real run: they would feed the worker settings, MCP
 * servers or instructions. `.git` is excluded — the worktree's own gitfile is expected there.
 */
const PREEXISTING_CONFIG_PATHS: readonly string[] = REAL_RUN_CONTROL_NAMES.filter((name) => name !== '.git');

/** A tool rule never starts with `-`, so it cannot be read as a CLI flag. */
const TOOL_RULE_START = /^[A-Za-z]/;

function validateRealRunConfig(opts: AgxClaudeCodeExecutorOptions, maxTurns: number): void {
  assertFilesystemToolsConfined(opts.allowedTools);
  const badDisallowed = opts.disallowedTools.filter((rule) => !TOOL_RULE_START.test(rule));
  if (badDisallowed.length > 0) {
    throw new RunApprovalError('MANIFEST_INVALID', `invalid disallowed tool rule(s): ${badDisallowed.join(', ')}`, {
      disallowedTools: badDisallowed,
    });
  }
  if (!Number.isFinite(opts.maxBudgetUsd) || opts.maxBudgetUsd <= 0 || opts.maxBudgetUsd > MAX_BUDGET_USD) {
    throw new RunApprovalError(
      'MANIFEST_INVALID',
      `per-action budget must be > 0 and <= ${MAX_BUDGET_USD} USD (ADR-0010); got ${String(opts.maxBudgetUsd)}`,
      { maxBudgetUsd: opts.maxBudgetUsd },
    );
  }
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new RunApprovalError('MANIFEST_INVALID', `maxTurns must be a positive integer; got ${String(maxTurns)}`, {
      maxTurns,
    });
  }
}

/** Real-run flags appended after the base argv (AGX-R11/R12). */
function buildWorkerArgv(config: {
  allowedTools: readonly string[];
  disallowedTools: readonly string[];
  maxBudgetUsd: number;
}): string[] {
  // `--allowedTools` only adds approvals (read-only Bash commands are auto-approved regardless), so
  // `--tools` restricts the available built-in set to the approved filesystem tools.
  const argv: string[] = ['--tools', allowedToolNames(config.allowedTools).join(',')];
  for (const rule of config.allowedTools) argv.push('--allowedTools', rule);
  for (const rule of [...config.disallowedTools, ...REAL_RUN_DENY_RULES]) argv.push('--disallowedTools', rule);
  argv.push('--max-budget-usd', String(config.maxBudgetUsd));
  argv.push(...REAL_RUN_CONFIG_FLAGS);
  return argv;
}

/** Whether anything — a dangling symlink included — sits at `target`. Fails closed on odd errors. */
function entryExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

type WorktreePreflight = { ok: true; gitDir: string } | { ok: false; reason: string };

/**
 * Pre-spawn worktree checks for a real run: no pre-existing config the worker would load, and a
 * git dir that lives outside the worktree (a worker-written `.git` gitfile would point inside it).
 * The git dir comes from the caller when it recorded one at worktree creation (`ctx.gitDir`), and
 * is resolved here otherwise. Never throws: every failure is a refusal.
 */
function preflightRealRunWorktree(worktreePath: string, knownGitDir: string | undefined): WorktreePreflight {
  const present = PREEXISTING_CONFIG_PATHS.filter((rel) => entryExists(path.join(worktreePath, rel)));
  if (present.length > 0) return { ok: false, reason: `worktree already contains worker config: ${present.join(', ')}` };
  let gitDir: string;
  let worktree: string;
  try {
    let candidate = knownGitDir;
    if (candidate === undefined) {
      const resolved = pinnedGit(['rev-parse', '--absolute-git-dir'], worktreePath);
      if (resolved.status !== 0) return { ok: false, reason: `worktree git dir unavailable: ${resolved.stderr.trim()}` };
      candidate = resolved.stdout.trim();
    }
    gitDir = realpathSync(candidate);
    worktree = realpathSync(worktreePath);
  } catch (err) {
    return { ok: false, reason: `worktree git dir unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (gitDir === worktree || gitDir.startsWith(worktree + path.sep)) {
    return { ok: false, reason: `worktree git dir ${gitDir} is inside the worktree` };
  }
  return { ok: true, gitDir };
}

/**
 * The worker child's environment, built at spawn time. `GIT_ENV` is a snapshot taken at module
 * load, so a real run builds a fresh copy: the AGX-R13 auth guard must check the exact
 * environment the worker receives.
 */
function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  // An empty key is "no key" to the auth guard; do not hand the CLI an ambiguous empty value.
  if (env.ANTHROPIC_API_KEY === '') delete env.ANTHROPIC_API_KEY;
  return env;
}

/**
 * Why a non-successful envelope failed (AGX-R19 `worker-failed` reasons). The max-turns and
 * budget-stop subtypes are the ones the AGX-R34 probe recorded on 2.1.285
 * (`tests/spikes/permission-probe-findings.md`). Any other error envelope is `error-result` —
 * never success.
 */
function classifyFailure(envelope: ResultEnvelope): AgentRunFailureClass {
  if (envelope.subtype === 'error_max_turns') return 'max-turns';
  if (envelope.subtype === 'error_max_budget_usd') return 'budget';
  if ((envelope.permission_denials?.length ?? 0) > 0) return 'permission-denied';
  return 'error-result';
}

export class AgxClaudeCodeExecutor implements Executor {
  readonly kind: ExecutorKind = 'claude-code';
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly noiseFilterPaths: readonly string[];
  private readonly maxTurns: number;
  private readonly permissionMode: RealRunPermissionMode;
  private readonly workerCommand: WorkerCommand;
  private readonly allowedTools: readonly string[];
  private readonly disallowedTools: readonly string[];
  private readonly maxBudgetUsd: number;
  private readonly authMode: RealRunAuthMode;
  private seq = 0;

  constructor(opts: AgxClaudeCodeExecutorOptions) {
    this.model = opts.model ?? DEFAULT_EXECUTOR_MODEL;
    this.timeoutMs = opts.timeoutMs ?? ACTION_TIMEOUT_MS;
    this.noiseFilterPaths = opts.noiseFilterPaths ?? DEFAULT_NOISE_FILTER_PATHS;
    this.maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    this.workerCommand = opts.workerCommand ?? DEFAULT_WORKER_COMMAND;
    // Fail closed at construction. Resolves only through the acceptEdits-only resolver (AGX-R11).
    this.permissionMode = resolveRealRunPermissionMode(opts.permissionMode ?? 'acceptEdits');
    validateRealRunConfig(opts, this.maxTurns);
    this.allowedTools = opts.allowedTools;
    this.disallowedTools = opts.disallowedTools;
    this.maxBudgetUsd = opts.maxBudgetUsd;
    this.authMode = opts.authMode;
  }

  async run(action: Action, ctx: RunContext): Promise<AgentRun> {
    const startedAt = new Date().toISOString();
    const base: AgentRun = {
      id: `${ctx.runId}:${action.id}:${++this.seq}`,
      planId: '', // stamped by the orchestrator
      stepId: '', // stamped by the orchestrator
      actionId: action.id,
      executor: this.kind,
      startedAt,
      status: 'failed',
    };

    // A real run never spawns on these paths, so it reports a failure class and no cost.
    const refuse = (stderr: string, failureClass: AgentRunFailureClass): AgentRun => ({
      ...base,
      endedAt: new Date().toISOString(),
      failureClass,
      stderr: `${stderr} (nothing spawned)`,
    });

    // The agent writes this worktree, so every engine git call here runs with fsmonitor and hooks
    // off, pinned to a git dir resolved before the agent ran when one is known.
    const preflight = preflightRealRunWorktree(ctx.worktreePath, ctx.gitDir);
    if (!preflight.ok) return refuse(`[executor] ${preflight.reason}`, 'worktree-refused');
    const runGit = (args: readonly string[]): GitResult => pinnedGit(args, ctx.worktreePath, preflight.gitDir);

    // The approved manifest fixes a real run's model; a per-attempt override cannot change it.
    if (ctx.model !== undefined && ctx.model !== this.model) {
      return refuse(`[executor] rejected attempt model '${ctx.model}' (real run: the approved model is fixed)`, 'mode-rejected');
    }

    // Ground-truth baseline (CLAUDE.md #2): never trust a run whose baseline we cannot read.
    const baseline = runGit(['rev-parse', 'HEAD']);
    if (baseline.status !== 0) {
      return refuse(`[executor] worktree baseline unavailable: ${baseline.stderr.trim()}`, 'worktree-refused');
    }
    const initialSha = baseline.stdout.trim();

    const prompt = action.payload.prompt ?? action.name;
    const requestedMode = action.payload.permissionMode;
    if (requestedMode !== undefined && requestedMode !== this.permissionMode) {
      // The approved manifest fixes the mode; a real-run action cannot change it, even to narrow.
      return refuse(
        `[executor] rejected action permissionMode '${String(requestedMode)}' (real run: the approved mode is fixed)`,
        'mode-rejected',
      );
    }

    // Send the prompt on stdin, so no prompt text can be parsed as a CLI flag or subcommand.
    const argv = [
      '-p',
      '--output-format',
      'json',
      '--permission-mode',
      this.permissionMode,
      '--model',
      this.model,
      '--max-turns',
      String(this.maxTurns),
      ...buildWorkerArgv({
        allowedTools: this.allowedTools,
        disallowedTools: this.disallowedTools,
        maxBudgetUsd: this.maxBudgetUsd,
      }),
    ];

    const env = workerEnv();
    try {
      assertAuthModeMatchesEnv(this.authMode, env);
    } catch (err) {
      return refuse(
        `[executor] AUTH_MODE_MISMATCH: ${err instanceof Error ? err.message : String(err)}`,
        'auth-mode-mismatch',
      );
    }

    const res = await spawnClaude(
      this.workerCommand,
      argv,
      ctx.worktreePath,
      env,
      ctx.signal,
      this.timeoutMs,
      prompt,
      true,
    );
    const endedAt = new Date().toISOString();

    // Activity oracle runs regardless of outcome (the agent may have made partial changes).
    const oracle = activityOracle(runGit, initialSha, this.noiseFilterPaths);

    let status: AgentRunStatus;
    // Real runs never default a missing cost to 0 (AGX-R12): unmetered stays undefined.
    let costUsd: number | undefined;
    let failureClass: AgentRunFailureClass | undefined;
    let tokens: number | undefined;
    let turns: number | undefined;
    let durationMs: number | undefined;
    let stderr = res.stderr;

    if (res.processGroupSurvived) {
      // The worker's processes may still be writing the worktree: nothing read from it is
      // trustworthy, so the run fails whatever the envelope says (AGX-R14).
      status = 'failed';
      failureClass = 'worker-not-terminated';
      stderr = `${stderr}\n[executor] worker process group still present after SIGKILL`.trim();
    } else if (res.killReason === 'cancel') {
      status = 'cancelled';
      failureClass = 'cancel';
      stderr = `${stderr}\n[executor] cancelled via AbortSignal (SIGTERM→SIGKILL)`.trim();
    } else if (res.killReason === 'timeout') {
      status = 'failed';
      failureClass = 'timeout';
      stderr = `${stderr}\n[executor] timed out after ${this.timeoutMs}ms (SIGTERM→SIGKILL)`.trim();
    } else if (res.killReason === 'spawn-error') {
      status = 'failed';
      failureClass = 'spawn-error';
      stderr = `${stderr}\n[executor] claude failed to spawn: ${res.spawnErrorMessage ?? 'unknown'} (is the CLI installed and logged in?)`.trim();
    } else {
      const envelope = res.stdoutTruncated ? null : parseEnvelope(res.stdout);
      if (!envelope) {
        status = 'failed';
        failureClass = 'malformed-output';
        stderr = res.stdoutTruncated
          ? `${stderr}\n[executor] RUN_FAIL: stdout exceeded ${PROCESS_GROUP_STDOUT_MAX_BYTES} bytes`.trim()
          : `${stderr}\n[executor] RUN_FAIL: stdout was not a parseable result envelope (exit ${res.code})`.trim();
      } else {
        status = classify(envelope, res.code);
        if (status === 'failed') failureClass = classifyFailure(envelope);
        if (status === 'succeeded' && (envelope.permission_denials?.length ?? 0) > 0) {
          // A real-run worker that hit a denied tool attempted something outside its approved
          // allowlist; that is a worker failure (AGX-R19), never a success handed to the verifier.
          status = 'failed';
          failureClass = 'permission-denied';
        }
        tokens = envelope.usage?.output_tokens;
        turns = envelope.num_turns;
        durationMs = envelope.duration_ms;
        if (typeof envelope.total_cost_usd === 'number') {
          costUsd = envelope.total_cost_usd;
        } else if (status === 'succeeded') {
          // A result without a cost figure cannot be metered, so it cannot succeed (AGX-R12).
          status = 'failed';
          failureClass = 'cost-unmetered';
          stderr = `${stderr}\n[executor] cost-unmetered: result envelope has no total_cost_usd`.trim();
        }
      }
    }

    const run: AgentRun = {
      ...base,
      endedAt,
      status,
      stdout: res.stdout,
      stderr,
    };
    if (costUsd !== undefined) run.costUsd = costUsd;
    if (failureClass !== undefined) run.failureClass = failureClass;
    if (res.code !== null) run.exitCode = res.code;
    if (tokens !== undefined) run.tokens = tokens;
    if (turns !== undefined) run.turns = turns;
    if (durationMs !== undefined) run.durationMs = durationMs;
    if (oracle.diffRef !== undefined) run.diffRef = oracle.diffRef;
    return run;
  }
}
