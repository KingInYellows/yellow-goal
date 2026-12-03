/**
 * `claude-code` executor adapter (v1's only executor — `.claude/specs/executor-router.md`).
 * Promoted from the de-risk spike: spawns headless `claude -p --output-format json` in the run's
 * worktree, captures the real result, and reads ground truth from the worktree (CLAUDE.md #2).
 *
 * Two oracles, never conflated (plan §"Two distinct oracles"):
 *  - The **activity oracle** here (`git status --porcelain` non-empty after noise-filtering OR a
 *    moved HEAD) only answers "did the agent change anything" → populates `AgentRun.diffRef`.
 *  - The **verify oracle** (an action's `verify.command` exit code, run by the orchestrator) is the
 *    ONLY thing that gates pass/fail. This module never touches verify.
 *
 * Ground truth MUST use porcelain/HEAD, never `git diff <sha>` — the agent creates NEW UNTRACKED
 * files and `git diff` misses them entirely (spike §5, the headline de-risking result). Every git
 * call runs through `pinnedGit` (fsmonitor and hooks off), because the agent writes the worktree.
 *
 * For approval-gated real runs (ADR-0020), use `AgxClaudeCodeExecutor` (`./agx-claude-code-executor.ts`).
 */
import { ACTION_TIMEOUT_MS, DEFAULT_EXECUTOR_MODEL, DEFAULT_NOISE_FILTER_PATHS } from '../orchestrator/guardrails';
import type { Action, ExecutorKind } from '../planner/types';
import type { AgentRun, AgentRunStatus, Executor, RunContext } from '../types';
import {
  activityOracle,
  classify,
  DEFAULT_MAX_TURNS,
  DEFAULT_WORKER_COMMAND,
  parseEnvelope,
  spawnClaude,
  type WorkerCommand,
} from './claude-process';
import { GIT_ENV, type GitResult, pinnedGit } from './worktree';

export type { WorkerCommand } from './claude-process';

/**
 * Permission handling is FAIL-CLOSED (guidance invariant: "unknown permission profile must be
 * rejected"; never fall back to a bypass-style mode).
 *
 * - The HOST configures the run's mode explicitly via `ClaudeCodeExecutorOptions.permissionMode`;
 *   an unknown configured value throws at construction. `bypassPermissions` is never a default —
 *   a call site that wants it must say so (ADR-0009 blast-radius posture is a host decision).
 * - An LLM-authored action payload may only *narrow* the mode: it can request a mode from
 *   `ACTION_REQUESTABLE_MODES` that is no more permissive than the configured mode. An absent
 *   payload mode uses the configured mode; an unknown payload mode or an escalation attempt fails
 *   the action closed (no spawn) instead of being coerced to anything executable.
 *
 * Mode names revalidated against `claude --help` (2026-08-22): the CLI accepts acceptEdits, auto,
 * bypassPermissions, manual, dontAsk, plan. Only the three below are meaningful for headless runs.
 */
export type ClaudePermissionMode = 'plan' | 'acceptEdits' | 'bypassPermissions';
const VALID_PERMISSION_MODES: ReadonlySet<string> = new Set(['plan', 'acceptEdits', 'bypassPermissions']);
/** Modes an action payload may request. `bypassPermissions` is deliberately absent: only explicit
 *  host configuration may select it, never LLM-authored content. */
const ACTION_REQUESTABLE_MODES: ReadonlySet<string> = new Set(['plan', 'acceptEdits']);
/** Permissiveness order for the narrowing rule (lower = stricter). */
const MODE_RANK: Readonly<Record<ClaudePermissionMode, number>> = {
  plan: 0,
  acceptEdits: 1,
  bypassPermissions: 2,
};

export interface ClaudeCodeExecutorOptions {
  /** Claude model alias passed via `--model` (default from guardrails). */
  model?: string;
  /** Per-action timeout in ms (default `ACTION_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Activity-oracle noise filter (default from guardrails). */
  noiseFilterPaths?: readonly string[];
  /** `--max-turns` cap (default 10). */
  maxTurns?: number;
  /**
   * Explicit host-configured `--permission-mode` (default `acceptEdits`). `bypassPermissions` must
   * be opted into explicitly by the call site — it is never a fallback. Unknown values throw.
   */
  permissionMode?: ClaudePermissionMode;
  /** The worker process (default `claude`). Constructor-only by design (AGX-R15). */
  workerCommand?: WorkerCommand;
}

/** Legacy mode resolution: fail closed on an unknown configured mode. */
function legacyPermissionMode(configured: string): ClaudePermissionMode {
  // An unknown configured mode is a host config error, not something to coerce. The default is
  // acceptEdits, never bypassPermissions.
  if (!VALID_PERMISSION_MODES.has(configured)) {
    throw new Error(
      `[executor] unknown permissionMode '${configured}' — valid: ${[...VALID_PERMISSION_MODES].join(', ')} (fail-closed; bypassPermissions is never a fallback)`,
    );
  }
  return configured as ClaudePermissionMode;
}

export class ClaudeCodeExecutor implements Executor {
  readonly kind: ExecutorKind = 'claude-code';
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly noiseFilterPaths: readonly string[];
  private readonly maxTurns: number;
  private readonly permissionMode: ClaudePermissionMode;
  private readonly workerCommand: WorkerCommand;
  private seq = 0;

  constructor(opts: ClaudeCodeExecutorOptions = {}) {
    this.model = opts.model ?? DEFAULT_EXECUTOR_MODEL;
    this.timeoutMs = opts.timeoutMs ?? ACTION_TIMEOUT_MS;
    this.noiseFilterPaths = opts.noiseFilterPaths ?? DEFAULT_NOISE_FILTER_PATHS;
    this.maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    this.workerCommand = opts.workerCommand ?? DEFAULT_WORKER_COMMAND;
    // Fail closed at construction.
    this.permissionMode = legacyPermissionMode(opts.permissionMode ?? 'acceptEdits');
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

    const refuse = (stderr: string): AgentRun => ({
      ...base,
      endedAt: new Date().toISOString(),
      costUsd: 0,
      stderr,
    });

    // The agent writes this worktree, so every engine git call here runs with fsmonitor and hooks
    // off, pinned to a git dir resolved before the agent ran when one is known.
    const runGit = (args: readonly string[]): GitResult => pinnedGit(args, ctx.worktreePath, ctx.gitDir);

    const model = ctx.model ?? this.model;

    // Ground-truth baseline (CLAUDE.md #2): never trust a run whose baseline we cannot read.
    const baseline = runGit(['rev-parse', 'HEAD']);
    if (baseline.status !== 0) {
      return refuse(`[executor] worktree baseline unavailable: ${baseline.stderr.trim()}`);
    }
    const initialSha = baseline.stdout.trim();

    const prompt = action.payload.prompt ?? action.name;
    // Fail-closed permission resolution (see module doc above): absent → the explicit
    // host-configured mode; a payload may only narrow within ACTION_REQUESTABLE_MODES; anything
    // unknown, or an attempt to escalate above the configured mode, fails the action WITHOUT
    // spawning — it is never coerced to bypassPermissions (or any other executable mode).
    const requestedMode = action.payload.permissionMode;
    let permissionMode: ClaudePermissionMode;
    if (requestedMode === undefined) {
      permissionMode = this.permissionMode;
    } else if (
      ACTION_REQUESTABLE_MODES.has(requestedMode) &&
      MODE_RANK[requestedMode as ClaudePermissionMode] <= MODE_RANK[this.permissionMode]
    ) {
      permissionMode = requestedMode as ClaudePermissionMode;
    } else {
      return refuse(
        `[executor] rejected action permissionMode '${String(requestedMode)}' (fail-closed: unknown or more permissive than configured '${this.permissionMode}'; never coerced to bypassPermissions)`,
      );
    }

    const argv = [
      '-p',
      prompt,
      '--output-format',
      'json',
      '--permission-mode',
      permissionMode,
      '--model',
      model,
      '--max-turns',
      String(this.maxTurns),
    ];

    const res = await spawnClaude(
      this.workerCommand,
      argv,
      ctx.worktreePath,
      GIT_ENV,
      ctx.signal,
      this.timeoutMs,
    );
    const endedAt = new Date().toISOString();

    // Activity oracle runs regardless of outcome (the agent may have made partial changes).
    const oracle = activityOracle(runGit, initialSha, this.noiseFilterPaths);

    let status: AgentRunStatus;
    let costUsd = 0;
    let tokens: number | undefined;
    let stderr = res.stderr;

    if (res.killReason === 'cancel') {
      status = 'cancelled';
      stderr = `${stderr}\n[executor] cancelled via AbortSignal (SIGTERM→SIGKILL)`.trim();
    } else if (res.killReason === 'timeout') {
      status = 'failed';
      stderr = `${stderr}\n[executor] timed out after ${this.timeoutMs}ms (SIGTERM→SIGKILL)`.trim();
    } else if (res.killReason === 'spawn-error') {
      status = 'failed';
      stderr = `${stderr}\n[executor] claude failed to spawn: ${res.spawnErrorMessage ?? 'unknown'} (is the CLI installed and logged in?)`.trim();
    } else {
      const envelope = parseEnvelope(res.stdout);
      if (!envelope) {
        status = 'failed';
        stderr = `${stderr}\n[executor] RUN_FAIL: stdout was not a parseable result envelope (exit ${res.code})`.trim();
      } else {
        status = classify(envelope, res.code);
        tokens = envelope.usage?.output_tokens;
        costUsd = envelope.total_cost_usd ?? 0;
      }
    }

    const run: AgentRun = {
      ...base,
      endedAt,
      status,
      stdout: res.stdout,
      stderr,
      costUsd,
    };
    if (res.code !== null) run.exitCode = res.code;
    if (tokens !== undefined) run.tokens = tokens;
    if (oracle.diffRef !== undefined) run.diffRef = oracle.diffRef;
    return run;
  }
}
