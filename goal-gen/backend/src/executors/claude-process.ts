/**
 * Shared subprocess, envelope-parsing, and activity-oracle helpers for Claude Code executors.
 * Mode-agnostic mechanics only: no permission-mode policy, no approval config, no credential checks.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AgentRunFailureClass, AgentRunStatus } from '../types';
import { type GitResult, parsePorcelainPaths } from './worktree';

/** SIGKILL escalation grace after SIGTERM on cancel/timeout (plan task 2.5). */
const SIGKILL_GRACE_MS = 5_000;
/** How often, and for how long at most, a process-group run polls for its worker's group to be gone. */
const GROUP_POLL_MS = 25;
const GROUP_GONE_TIMEOUT_MS = 5_000;
/** How often a live process-group worker's descendants are snapshotted (see `DescendantTracker`). */
const DESCENDANT_SNAPSHOT_MS = 200;
/** Process-group runs keep at most this much worker stdout (the result envelope is a few KiB); more is malformed. */
export const PROCESS_GROUP_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
/** Process-group runs keep only this rolling tail of worker stderr. */
const PROCESS_GROUP_STDERR_TAIL_BYTES = 64 * 1024;
export const DEFAULT_MAX_TURNS = 10;

/**
 * The `--output-format json` result envelope, validated defensively. The real shape has ~20
 * top-level keys (spike §2); `.passthrough()` keeps the unknown ones, and only the fields we read
 * are declared — all optional where the error variant may omit them. `subtype` is an open string.
 */
export const ResultEnvelope = z
  .object({
    type: z.literal('result'),
    subtype: z.string(),
    is_error: z.boolean(),
    result: z.string().optional(),
    error: z.string().optional(),
    session_id: z.string().optional(),
    num_turns: z.number().optional(),
    duration_ms: z.number().optional(),
    // A negative cost is not a meter reading: it fails parsing and ends as malformed output.
    total_cost_usd: z.number().finite().nonnegative().optional(),
    // Recorded on the success envelope (spike §2); read to classify worker failures.
    permission_denials: z.array(z.unknown()).optional(),
    terminal_reason: z.string().optional(),
    usage: z
      .object({
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
        cache_creation_input_tokens: z.number().optional(),
        cache_read_input_tokens: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type ResultEnvelope = z.infer<typeof ResultEnvelope>;

export type KillReason = 'none' | 'timeout' | 'cancel' | 'spawn-error';

export interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  killReason: KillReason;
  spawnErrorMessage?: string;
  /** Process-group runs: stdout exceeded `PROCESS_GROUP_STDOUT_MAX_BYTES` and was cut off. */
  stdoutTruncated?: boolean;
  /** Process-group runs: a process of the worker's group was still present after SIGKILL and the bounded wait. */
  processGroupSurvived?: boolean;
}

/**
 * The worker process to spawn: `file` plus leading `args`, followed by the claude argv. Settable
 * only through the executor constructor (AGX-R15) — never from environment variables or argv.
 */
export interface WorkerCommand {
  file: string;
  args: readonly string[];
}

export const DEFAULT_WORKER_COMMAND: WorkerCommand = { file: 'claude', args: [] };

/** What the executor reads of `/proc/<pid>/stat` (Linux only). */
interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  /** Field 22: clock ticks since boot at process start; with the pid it identifies a process. */
  start: string;
}

const PROC_AVAILABLE = existsSync('/proc/self/stat');

/**
 * Parse `/proc/<pid>/stat`. `comm` (field 2) may contain spaces and parentheses, so the remaining
 * fields are read after the LAST ')'. Undefined when the process is gone or unreadable.
 */
function readProcStat(pid: number): ProcStat | undefined {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined;
  }
  const close = text.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = text.slice(close + 2).split(' ');
  const [state, ppid, pgrp] = [fields[0], Number(fields[1]), Number(fields[2])];
  const start = fields[19];
  if (state === undefined || start === undefined || !Number.isInteger(ppid) || !Number.isInteger(pgrp)) return undefined;
  return { state, ppid, pgrp, start };
}

/** A zombie (`Z`) or dead (`X`) process can no longer execute or write anything. */
function isLiveState(state: string): boolean {
  return state !== 'Z' && state !== 'X';
}

function listProcPids(): number[] {
  try {
    return readdirSync('/proc')
      .filter((name) => /^[0-9]+$/.test(name))
      .map(Number);
  } catch {
    return [];
  }
}

/**
 * Whether process group `pgid` still has a LIVE member. A group holding only zombies (orphans
 * whose reaper is slow) does not count: they cannot run. Without `/proc`, falls back to
 * `kill(-pgid, 0)`, where EPERM means a member exists but is not ours.
 */
function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (!PROC_AVAILABLE) return true;
  for (const pid of listProcPids()) {
    const stat = readProcStat(pid);
    if (stat !== undefined && stat.pgrp === pgid && isLiveState(stat.state)) return true;
  }
  return false;
}

/**
 * Tracks the descendants of one worker, including ones that leave its process group or session,
 * which group signals cannot reach. Snapshots walk `/proc` ppid links from the worker pid while it
 * is alive (once it exits its children are reparented and the link is lost), and every process
 * records its start time so a reused pid is never signalled. A per-run token in the worker's
 * environment (inherited by descendants) additionally finds ones missed between snapshots.
 * Best effort: cgroup/container isolation is the real containment. No-op without `/proc`.
 */
class DescendantTracker {
  private readonly known = new Map<number, string>();
  /** The worker's own start time: once it is reaped its pid may belong to an unrelated process. */
  private readonly rootStart: string | undefined;
  constructor(
    private readonly rootPid: number,
    private readonly envToken: string,
  ) {
    // The tracker is built right after spawn, while the worker is alive and visible in /proc.
    if (PROC_AVAILABLE) this.rootStart = readProcStat(rootPid)?.start;
  }

  snapshot(): void {
    if (!PROC_AVAILABLE) return;
    const children = new Map<number, number[]>();
    const stats = new Map<number, ProcStat>();
    for (const pid of listProcPids()) {
      const stat = readProcStat(pid);
      if (stat === undefined) continue;
      stats.set(pid, stat);
      const siblings = children.get(stat.ppid);
      if (siblings) siblings.push(pid);
      else children.set(stat.ppid, [pid]);
    }
    // Never walk from a pid that no longer identifies the worker (reaped, possibly reused). An
    // unreadable start time at construction fails closed: scanEnvironments() still covers descendants.
    const root = stats.get(this.rootPid);
    if (this.rootStart === undefined || root === undefined || root.start !== this.rootStart) return;
    const queue = [this.rootPid];
    while (queue.length > 0) {
      for (const pid of children.get(queue.pop()!) ?? []) {
        const stat = stats.get(pid)!;
        if (isLiveState(stat.state)) this.known.set(pid, stat.start);
        queue.push(pid);
      }
    }
  }

  /** Adds every live process whose environment carries this run's token (same-user only). */
  private scanEnvironments(): void {
    const needle = Buffer.from(`YELLOW_GOAL_WORKER_TOKEN=${this.envToken}`);
    for (const pid of listProcPids()) {
      if (pid === process.pid || this.known.has(pid)) continue;
      try {
        if (!readFileSync(`/proc/${pid}/environ`).includes(needle)) continue;
      } catch {
        continue;
      }
      const stat = readProcStat(pid);
      if (stat !== undefined && isLiveState(stat.state)) this.known.set(pid, stat.start);
    }
  }

  /** SIGKILLs every recorded descendant still alive with its recorded start time; true if any is. */
  sweep(): boolean {
    if (!PROC_AVAILABLE) return false;
    this.snapshot();
    this.scanEnvironments();
    let anyAlive = false;
    for (const [pid, start] of this.known) {
      const stat = readProcStat(pid);
      if (stat === undefined || stat.start !== start || !isLiveState(stat.state)) continue;
      anyAlive = true;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    return anyAlive;
  }
}

/**
 * Worker process groups still running. If the engine process exits while one is live (an
 * uncaught error, `process.exit`), the exit hook SIGKILLs it, so a worker never outlives the
 * engine to keep spending. Death by an unhandled signal skips exit hooks; the engine maps the
 * termination signals onto its abort signal for the attempt instead.
 */
const liveWorkerGroups = new Set<number>();
let workerExitHookInstalled = false;

function trackWorkerGroup(pgid: number): void {
  if (!workerExitHookInstalled) {
    process.on('exit', () => {
      for (const group of liveWorkerGroups) signalProcessGroup(group, 'SIGKILL');
    });
    workerExitHookInstalled = true;
  }
  liveWorkerGroups.add(pgid);
}

function signalProcessGroup(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    // ESRCH: the group is already gone.
  }
}

/**
 * Polls until process group `pgid` has no live member and every tracked descendant is dead
 * (re-killing stragglers each poll), bounded by `GROUP_GONE_TIMEOUT_MS`; true once gone.
 */
async function waitForProcessGroupGone(pgid: number, tracker: DescendantTracker): Promise<boolean> {
  const deadline = Date.now() + GROUP_GONE_TIMEOUT_MS;
  while (processGroupAlive(pgid) || tracker.sweep()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  return true;
}

/**
 * Spawn the worker and resolve on the `close` event (all stdio flushed — NOT `exit`). Honors
 * cancellation via `signal` and a per-action timeout, both escalating SIGTERM → SIGKILL after a
 * grace period. Never rejects — a spawn error resolves with `killReason: 'spawn-error'`.
 *
 * With `processGroup` (AGX-R14) the worker leads its own process group: every signal goes to the
 * whole group, so a descendant that ignores SIGTERM is still killed, and once the worker exits any
 * descendant it left behind is killed at once. Zombie-only groups count as gone. A descendant that
 * leaves the group (a new session) is out of signal reach, so, while the worker lives, its
 * descendants are snapshotted (every ~200 ms and on output, via /proc ppid links with start times
 * against pid reuse, plus an environment token inherited by descendants) and, after the worker
 * exits, each one still alive is SIGKILLed. This is best effort: a descendant that escapes and
 * re-parents between snapshots and scrubs its environment is missed, so cgroup or container
 * isolation is the real containment. The promise resolves only after the group and all tracked
 * descendants are gone, or with `processGroupSurvived` when the bounded wait gives up. Output is
 * bounded too: stdout is capped and stderr keeps a rolling tail.
 */
export function spawnClaude(
  command: WorkerCommand,
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeoutMs: number,
  stdinText?: string,
  processGroup = false,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const envToken = randomBytes(16).toString('hex');
    if (processGroup) env = { ...env, YELLOW_GOAL_WORKER_TOKEN: envToken };
    // Fix 2: wrap spawn so a synchronous throw (bad cwd, ENOENT, etc.) resolves as spawn-error
    // rather than rejecting or escaping as an unhandled exception.
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.file, [...command.args, ...argv], {
        cwd,
        env,
        stdio: [stdinText === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: processGroup,
      });
      if (stdinText !== undefined) {
        // A worker that exits without reading stdin must not crash the engine with EPIPE.
        child.stdin?.on('error', () => {});
        child.stdin?.end(stdinText);
      }
    } catch (spawnErr) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        killReason: 'spawn-error',
        spawnErrorMessage: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
      });
      return;
    }

    let out: Buffer[] = [];
    let err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let stdoutTruncated = false;
    child.stdout?.on('data', (d: Buffer) => {
      if (processGroup && outBytes + d.length > PROCESS_GROUP_STDOUT_MAX_BYTES) {
        stdoutTruncated = true;
        return;
      }
      outBytes += d.length;
      out.push(d);
    });
    child.stderr?.on('data', (d: Buffer) => {
      err.push(d);
      errBytes += d.length;
      if (processGroup && errBytes > 2 * PROCESS_GROUP_STDERR_TAIL_BYTES) {
        const tail = Buffer.concat(err).subarray(-PROCESS_GROUP_STDERR_TAIL_BYTES);
        err = [tail];
        errBytes = tail.length;
      }
    });
    const stdoutText = (): string => Buffer.concat(out).toString('utf8');
    const stderrText = (): string => {
      const all = Buffer.concat(err);
      return (processGroup ? all.subarray(-PROCESS_GROUP_STDERR_TAIL_BYTES) : all).toString('utf8');
    };

    let killReason: KillReason = 'none';
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
    // Fix 3: settled guard — 'error' and 'close' can both fire; first one wins.
    let settled = false;

    const pgid = processGroup ? child.pid : undefined;
    const sendSignal = (sig: NodeJS.Signals): void => {
      if (pgid !== undefined) signalProcessGroup(pgid, sig);
      else child.kill(sig);
    };

    const escalate = (reason: Exclude<KillReason, 'none' | 'spawn-error'>): void => {
      if (killReason !== 'none') return; // already terminating
      killReason = reason;
      sendSignal('SIGTERM');
      sigkillTimer = setTimeout(() => sendSignal('SIGKILL'), SIGKILL_GRACE_MS);
    };

    // A worker that has exited has no legitimate descendants: kill any it left behind (they may
    // hold its stdout open, which would otherwise delay 'close' until the timeout). A descendant
    // that left the group (a new session) is out of reach; if it still holds the pipes once the
    // bounded wait is over, they are destroyed so 'close' fires, and the run fails as untrusted.
    let pipesHeld = false;
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const tracker = new DescendantTracker(child.pid ?? -1, envToken);
    let snapshotTimer: ReturnType<typeof setInterval> | undefined;
    if (pgid !== undefined) {
      trackWorkerGroup(pgid);
      tracker.snapshot();
      snapshotTimer = setInterval(() => tracker.snapshot(), DESCENDANT_SNAPSHOT_MS);
      let lastOutputSnapshot = 0;
      const snapshotOnOutput = (): void => {
        const now = Date.now();
        if (now - lastOutputSnapshot < 50) return;
        lastOutputSnapshot = now;
        tracker.snapshot();
      };
      child.stdout?.on('data', snapshotOnOutput);
      child.stderr?.on('data', snapshotOnOutput);
      child.once('exit', () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (snapshotTimer) clearInterval(snapshotTimer);
        tracker.sweep();
        if (processGroupAlive(pgid)) signalProcessGroup(pgid, 'SIGKILL');
        pipeTimer = setTimeout(() => {
          pipesHeld = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, GROUP_GONE_TIMEOUT_MS);
      });
    }

    timeoutTimer = setTimeout(() => escalate('timeout'), timeoutMs);
    const onAbort = (): void => escalate('cancel');
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    const finish = (res: SpawnResult): void => {
      if (settled) return; // idempotent — 'error' + 'close' can both fire
      settled = true;
      clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (pipeTimer) clearTimeout(pipeTimer);
      if (snapshotTimer) clearInterval(snapshotTimer);
      if (pgid !== undefined) liveWorkerGroups.delete(pgid);
      signal.removeEventListener('abort', onAbort);
      resolve(res);
    };

    child.on('error', (e) =>
      finish({
        code: null,
        signal: null,
        stdout: stdoutText(),
        stderr: stderrText(),
        killReason: 'spawn-error',
        spawnErrorMessage: e.message,
      }),
    );
    child.on('close', (code, sig) => {
      // Captured now: the timers below are disarmed before the group wait, so a worker that
      // exited on its own is never relabelled timeout/cancel while its descendants are reaped.
      const reasonAtClose = killReason;
      const result = (groupSurvived = false): SpawnResult => ({
        code,
        signal: sig,
        stdout: stdoutText(),
        stderr: stderrText(),
        killReason: reasonAtClose,
        ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(groupSurvived ? { processGroupSurvived: true } : {}),
      });
      if (pgid === undefined) {
        finish(result());
        return;
      }
      clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (pipeTimer) clearTimeout(pipeTimer);
      if (snapshotTimer) clearInterval(snapshotTimer);
      signal.removeEventListener('abort', onAbort);
      // Only a group that still has members is signalled: an empty group's id may be reused.
      tracker.sweep();
      if (processGroupAlive(pgid)) signalProcessGroup(pgid, 'SIGKILL');
      void waitForProcessGroupGone(pgid, tracker).then((gone) => finish(result(!gone || pipesHeld)));
    });
  });
}

/** JSON.parse the stdout; on failure, retry fallback strategies; null if still unparseable. */
export function parseEnvelope(stdout: string): ResultEnvelope | null {
  type ParseOutcome =
    | { kind: 'valid'; envelope: ResultEnvelope }
    | { kind: 'invalid-result' }
    | { kind: 'other' };

  const classifyJson = (text: string): ParseOutcome => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: 'other' };
    }
    const v = ResultEnvelope.safeParse(parsed);
    if (v.success) return { kind: 'valid', envelope: v.data };
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).type === 'result'
    ) {
      return { kind: 'invalid-result' };
    }
    return { kind: 'other' };
  };

  const direct = classifyJson(stdout);
  if (direct.kind === 'valid') return direct.envelope;
  if (direct.kind === 'invalid-result') return null;

  // Fix 6: Fallback strategy — claude may prepend a banner or emit multiple JSON objects.
  // First try the last non-empty line (the result envelope is typically the final line).
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line.length > 0) {
      const fromLine = classifyJson(line);
      if (fromLine.kind === 'valid') return fromLine.envelope;
      if (fromLine.kind === 'invalid-result') return null;
      break; // only try the last non-empty line before falling back to brace-scan
    }
  }

  // Last resort: single-pass O(N) backward stack scan for JSON-object {...} blocks,
  // checking the rightmost-ending outer objects first.
  const closeStack: number[] = [];
  const candidates: Array<{ start: number; end: number }> = [];
  for (let i = stdout.length - 1; i >= 0; i--) {
    const ch = stdout[i];
    if (ch === '}') {
      closeStack.push(i);
    } else if (ch === '{' && closeStack.length > 0) {
      const end = closeStack.pop()!;
      // Only consider blocks whose first non-whitespace token is '"' (JSON object key).
      let k = i + 1;
      while (k < end && (stdout[k] === ' ' || stdout[k] === '\t' || stdout[k] === '\r' || stdout[k] === '\n')) {
        k++;
      }
      if (k < end && stdout[k] === '"') {
        while (candidates.length > 0) {
          const prev = candidates[candidates.length - 1]!;
          if (prev.start > i && prev.end < end) candidates.pop();
          else break;
        }
        candidates.push({ start: i, end });
      }
    }
  }
  for (const { start, end } of candidates) {
    const res = classifyJson(stdout.slice(start, end + 1));
    if (res.kind === 'valid') return res.envelope;
    if (res.kind === 'invalid-result') return null;
  }
  return null;
}

/** Success = exit 0 AND is_error false AND subtype 'success' (exit code alone is unreliable — spike §3). */
export function classify(envelope: ResultEnvelope, exitCode: number | null): AgentRunStatus {
  return exitCode === 0 && envelope.is_error === false && envelope.subtype === 'success'
    ? 'succeeded'
    : 'failed';
}

/** A path is noise if any noise entry equals it, prefixes it, or appears as one of its segments. */
function isNoise(path: string, noise: readonly string[]): boolean {
  const segments = path.split('/');
  return noise.some((n) => path === n || path.startsWith(`${n}/`) || segments.includes(n));
}

/**
 * Why a non-successful envelope failed (AGX-R19 `worker-failed` reasons). The max-turns and
 * budget-stop subtypes are the ones the AGX-R34 probe recorded on 2.1.285
 * (`tests/spikes/permission-probe-findings.md`). Any other error envelope is `error-result` —
 * never success.
 */
export function classifyFailure(envelope: ResultEnvelope): AgentRunFailureClass {
  if (envelope.subtype === 'error_max_turns') return 'max-turns';
  if (envelope.subtype === 'error_max_budget_usd') return 'budget';
  if ((envelope.permission_denials?.length ?? 0) > 0) return 'permission-denied';
  return 'error-result';
}

export interface OracleResult {
  changed: boolean;
  diffRef: string | undefined;
}

/**
 * Activity oracle (CLAUDE.md #2): did the agent change the worktree, ignoring known agent-env noise
 * (`ruvector.db`, `.claude/`, …)? A FAILED git query must never masquerade as "no change" — we
 * report unknown (`diffRef` undefined) rather than a false "clean". This does NOT gate pass/fail.
 */
export function activityOracle(
  runGit: (args: readonly string[]) => GitResult,
  initialSha: string,
  noise: readonly string[],
): OracleResult {
  // Fix 4: use -z (NUL-delimited) so paths with spaces/unicode are never C-quoted.
  const statusRes = runGit(['status', '--porcelain', '-z']);
  const headRes = runGit(['rev-parse', 'HEAD']);
  // Fix 5: git failure must NOT return changed:false (false-clean). Return changed:true so the
  // orchestrator treats it as unknown/changed rather than silently treating the run as clean.
  if (statusRes.status !== 0 || headRes.status !== 0) return { changed: true, diffRef: undefined };

  // No trim(): with -z the first entry of an unstaged change starts with a space (` M path`), and
  // trimming it would shift the path by one character. The parser already skips empty tokens.
  const meaningful = parsePorcelainPaths(statusRes.stdout).filter((p) => !isNoise(p, noise));
  const headSha = headRes.stdout.trim();
  const headMoved = headSha !== initialSha;
  const changed = meaningful.length > 0 || headMoved;
  if (!changed) return { changed: false, diffRef: undefined };
  return { changed: true, diffRef: headMoved ? `commit:${headSha.slice(0, 12)}` : `dirty:${meaningful.length}` };
}
