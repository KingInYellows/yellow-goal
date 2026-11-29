/**
 * Target-bound VS-04 clean-checkout observer (TBX-R6, R18, R19).
 *
 * Executes requiredChecks inside SandboxAdapter.runVerifier (bwrap --unshare-net, zero credentials,
 * MS_RDONLY roMounts), measures pre/post check trees excluding declared roMounts mountpoints,
 * verifies pre/post roMounts provenance digests, and records evidence via the installed
 * `acceptance record` CLI boundary.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AcceptanceEvidenceSchemaVersion,
  MUTATED_CANDIDATE_REASON,
  type AcceptanceEvidenceRecord,
} from '../cli/acceptance-evidence';
import { ObservedFixtureError, RunApprovalError } from '../cli/errors';
import { sha256File, sha256Hex } from '../cli/implementation-revision';
import { RECORDER_OUTPUT_LIMIT, runBoundedArgv } from '../cli/observed-fixture-child';
import type { RecorderInvocation } from '../cli/observed-fixture-decider';
import type { ObservationFault, ObservedCheckOutcome } from '../cli/observed-fixture-observer';
import { recorderRepresentable } from '../cli/observed-fixture-command';
import type { SandboxAdapter, SandboxReadOnlyMount, SandboxResult } from '../sandbox/types';
import { buildTargetBoundGitEnv, runTargetBoundGit } from './checkout';
import { isSameOrInside } from '../cli/run-manifest';
import {
  normalizeRoMountPath,
  validateTargetBoundRoMounts,
  type TargetBoundRequiredCheck,
} from './manifest';

export interface RoMountsProvenance {
  readonly paths: string[];
  readonly provenanceDigest: string;
}

export interface TargetBoundObservationResult {
  readonly baseRevision: string;
  readonly candidateCommit: string;
  readonly candidateTree: string;
  readonly roMountsProvenanceDigest: string;
  readonly roMountsMutated: boolean;
  readonly checks: ObservedCheckOutcome[];
  readonly faults: ObservationFault[];
  readonly recorder: RecorderInvocation | null;
}

function isInsideRoMount(relPath: string, roMounts: readonly string[]): boolean {
  const norm = relPath.split(path.sep).join('/');
  return roMounts.some((mount) => norm === mount || norm.startsWith(`${mount}/`));
}

export function computeRoMountsProvenanceDigest(targetRepository: string, roMounts: readonly string[]): string {
  const normalized = [...new Set(roMounts.map(normalizeRoMountPath))].sort();
  validateTargetBoundRoMounts(targetRepository, normalized);
  const canonRepo = realpathSync(targetRepository);
  if (normalized.length === 0) {
    return sha256Hex('roMounts:empty\n');
  }

  const lines: string[] = [];
  const visit = (full: string, rel: string): void => {
    let st: Stats;
    try {
      st = lstatSync(full);
    } catch (err) {
      throw new RunApprovalError(
        'RO_MOUNT_INVALID',
        `roMount entry disappeared during provenance digest: ${rel} (${err instanceof Error ? err.message : String(err)})`,
        { path: rel },
      );
    }
    if (st.isSymbolicLink()) {
      lines.push(`S:${rel}:${readlinkSync(full)}`);
      return;
    }
    if (st.isDirectory()) {
      lines.push(`D:${rel}:${(st.mode & 0o7777).toString(8)}`);
      const children = readdirSync(full).sort();
      for (const child of children) {
        visit(path.join(full, child), `${rel}/${child}`);
      }
      return;
    }
    if (st.isFile()) {
      lines.push(`F:${rel}:${(st.mode & 0o7777).toString(8)}:${sha256File(full)}`);
      return;
    }
    throw new RunApprovalError('RO_MOUNT_INVALID', `unsupported entry type inside roMount: ${rel}`, { path: rel });
  };

  for (const mount of normalized) {
    visit(path.join(canonRepo, mount), mount);
  }
  return sha256Hex(`${lines.join('\n')}\n`);
}

function walkRepoExcludingRoMounts(
  root: string,
  dir: string,
  roMounts: readonly string[],
  visit: (full: string, name: string, relPosix: string, stat: Stats) => void,
): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const relPosix = path.relative(root, full).split(path.sep).join('/');
    if (dir === root && name === '.git') continue;
    if (isInsideRoMount(relPosix, roMounts)) continue;
    const stat = lstatSync(full);
    visit(full, name, relPosix, stat);
    if (stat.isDirectory() && name !== '.git') {
      walkRepoExcludingRoMounts(root, full, roMounts, visit);
    }
  }
}

function findEmptyDirsExcludingRoMounts(repo: string, roMounts: readonly string[]): string[] {
  const found: string[] = [];
  walkRepoExcludingRoMounts(repo, repo, roMounts, (full, _name, relPosix, stat) => {
    if (!stat.isDirectory()) return;
    if (readdirSync(full).length === 0) found.push(relPosix);
  });
  return found;
}

function findNestedGitExcludingRoMounts(repo: string, roMounts: readonly string[]): string[] {
  const found: string[] = [];
  walkRepoExcludingRoMounts(repo, repo, roMounts, (_full, name, relPosix) => {
    if (name === '.git') found.push(relPosix);
  });
  return found;
}

function findEscapingSymlinksExcludingRoMounts(repo: string, roMounts: readonly string[]): string[] {
  const found: string[] = [];
  const root = path.resolve(repo);
  walkRepoExcludingRoMounts(repo, repo, roMounts, (full, _name, relPosix, stat) => {
    if (!stat.isSymbolicLink()) return;
    const resolved = path.resolve(path.dirname(full), readlinkSync(full));
    const relative = path.relative(root, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      found.push(relPosix);
    }
  });
  return found;
}

function listGitlinks(repo: string): string[] {
  const res = runTargetBoundGit(['-C', repo, '-c', 'core.quotePath=false', 'ls-files', '-s'], repo);
  if (res.status !== 0) return [];
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('160000 '))
    .map((line) => line.split(/\s+/).slice(3).join(' '))
    .filter((value) => value.length > 0);
}

function submoduleExtraPaths(repo: string): string[] {
  const dirty: string[] = [];
  for (const gitlink of listGitlinks(repo)) {
    const inner = path.join(repo, gitlink);
    const status = spawnSync('git', ['-C', inner, 'status', '--porcelain', '--ignored'], {
      encoding: 'utf8',
      env: buildTargetBoundGitEnv(),
      timeout: 15_000,
    });
    if (status.status !== 0 || (status.stdout ?? '').trim() !== '') dirty.push(gitlink);
  }
  return dirty;
}

function realIndexDirty(repo: string): boolean {
  const cached = runTargetBoundGit(['-C', repo, 'diff', '--cached', '--quiet'], repo);
  return cached.status !== 0;
}

function collectPreconditionFaultsExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
): ObservationFault[] {
  const faults: ObservationFault[] = [];
  if (realIndexDirty(repo)) {
    faults.push({ code: 'REAL_INDEX_DIRTY', message: 'real index is not clean before observation' });
  }
  const empty = findEmptyDirsExcludingRoMounts(repo, roMounts);
  if (empty.length > 0) {
    faults.push({ code: 'EMPTY_DIRECTORY', message: `empty directories before measurement: ${empty.join(', ')}` });
  }
  const nested = findNestedGitExcludingRoMounts(repo, roMounts);
  if (nested.length > 0) {
    faults.push({ code: 'EMBEDDED_REPOSITORY', message: `nested .git before measurement: ${nested.join(', ')}` });
  }
  const escaping = findEscapingSymlinksExcludingRoMounts(repo, roMounts);
  if (escaping.length > 0) {
    faults.push({ code: 'ESCAPING_SYMLINK', message: `escaping symlink: ${escaping.join(', ')}` });
  }
  const dirtySubs = submoduleExtraPaths(repo);
  if (dirtySubs.length > 0) {
    faults.push({ code: 'SUBMODULE_DIRTY', message: `dirty or extra-path submodule: ${dirtySubs.join(', ')}` });
  }
  return faults;
}

function leftoverMutationReasonExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
): string | undefined {
  if (findEmptyDirsExcludingRoMounts(repo, roMounts).length > 0) return MUTATED_CANDIDATE_REASON;
  if (findNestedGitExcludingRoMounts(repo, roMounts).length > 0) return MUTATED_CANDIDATE_REASON;
  if (findEscapingSymlinksExcludingRoMounts(repo, roMounts).length > 0) return MUTATED_CANDIDATE_REASON;
  if (submoduleExtraPaths(repo).length > 0) return MUTATED_CANDIDATE_REASON;
  return undefined;
}

function trackedRoMountsInCommit(repo: string, candidateCommit: string, roMounts: readonly string[]): Set<string> {
  const tracked = new Set<string>();
  for (const mount of roMounts) {
    const res = runTargetBoundGit(['-C', repo, 'ls-tree', '-r', '-z', '--name-only', candidateCommit, '--', mount], repo);
    if (res.status === 0 && res.stdout.trim() !== '') {
      tracked.add(mount);
    }
  }
  return tracked;
}

function measureTreeExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
  trackedRoMounts: ReadonlySet<string>,
): string {
  const scratch = mkdtempSync(path.join(tmpdir(), 'goal-gen-tbx-measure-'));
  try {
    const objectsRes = runTargetBoundGit(['-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'], repo);
    if (objectsRes.status !== 0) {
      throw new Error(`rev-parse objects failed: ${objectsRes.stderr.trim()}`);
    }
    const measureEnv: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectsRes.stdout.trim(),
      GIT_INDEX_FILE: path.join(scratch, 'index'),
    });
    const addRes = runTargetBoundGit(['-C', repo, 'add', '-A', '--force'], repo, { env: measureEnv });
    if (addRes.status !== 0) {
      throw new Error(`git add -A failed during measurement: ${addRes.stderr.trim()}`);
    }
    for (const mount of roMounts) {
      if (trackedRoMounts.has(mount)) continue;
      runTargetBoundGit(['-C', repo, 'rm', '-rf', '--cached', '--ignore-unmatch', '-q', '--', mount], repo, {
        env: measureEnv,
      });
    }
    const writeTreeRes = runTargetBoundGit(['-C', repo, 'write-tree'], repo, { env: measureEnv });
    if (writeTreeRes.status !== 0) {
      throw new Error(`write-tree failed during measurement: ${writeTreeRes.stderr.trim()}`);
    }
    return writeTreeRes.stdout.trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function notRunRow(check: TargetBoundRequiredCheck, reason: string): ObservedCheckOutcome {
  return {
    id: check.id,
    command: check.command,
    cwd: check.cwd,
    status: 'not-run',
    reason,
  };
}

function goalGenBin(): string {
  return fileURLToPath(new URL('../../../bin/goal-gen.mjs', import.meta.url));
}

function omitUndefined<T extends Record<string, unknown>>(row: T): T {
  const entries = Object.entries(row).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries) as T;
}

export function buildTargetBoundRecorderFixture(input: {
  baseSha: string;
  candidateCommit: string;
  candidateTree: string;
  requiredChecks: readonly TargetBoundRequiredCheck[];
  outcomes: readonly ObservedCheckOutcome[];
}): Record<string, unknown> {
  const identity = { kind: 'commit' as const, value: input.candidateCommit };
  return {
    schemaVersion: AcceptanceEvidenceSchemaVersion,
    baseRevision: input.baseSha,
    candidateIdentity: identity,
    candidateTree: input.candidateTree,
    requiredChecks: input.requiredChecks.map((check) => ({
      id: check.id,
      command: check.command,
      cwd: check.cwd,
    })),
    checks: input.outcomes.map((row) =>
      omitUndefined({
        id: row.id,
        status: row.status,
        command: row.command,
        cwd: row.cwd,
        candidateIdentity: identity,
        preCheckTree: row.preCheckTree,
        postCheckTree: row.postCheckTree,
        exitStatus: row.exitStatus,
        reason: row.reason,
        signal: row.signal,
      }),
    ),
  };
}

function writeSafeSentinel(dir: string, name: string, marker: string): void {
  const quotedMarker = `'${marker.replace(/'/g, `'\\''`)}'`;
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/bin/sh\nprintf invoked > ${quotedMarker}\nexit 97\n`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  chmodSync(filePath, 0o755);
}

export async function invokeTargetBoundRecorder(
  fixture: Record<string, unknown>,
): Promise<RecorderInvocation> {
  const work = await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-recorder-'));
  try {
    const fixturePath = path.join(work, 'fixture.json');
    const sentinel = path.join(work, 'sentinel-bin');
    mkdirSync(sentinel);
    writeFileSync(fixturePath, `${JSON.stringify(fixture)}\n`, 'utf8');
    const gitMarker = path.join(work, 'git-invoked');
    writeSafeSentinel(sentinel, 'git', gitMarker);

    const commandMarkers: string[] = [];
    const required = Array.isArray(fixture.requiredChecks) ? fixture.requiredChecks : [];
    for (let idx = 0; idx < required.length; idx += 1) {
      const entry = required[idx];
      if (typeof entry !== 'object' || entry === null) continue;
      const command = (entry as { command?: unknown }).command;
      if (typeof command === 'string' && command.length > 0 && !command.includes('/') && !command.includes('\0')) {
        const binName = command.trim().split(/\s+/)[0] ?? '';
        if (binName.length > 0 && !binName.includes('/') && binName !== 'git') {
          const marker = path.join(work, `cmd-${idx}-invoked`);
          commandMarkers.push(marker);
          writeSafeSentinel(sentinel, binName, marker);
        }
      }
    }

    const env: NodeJS.ProcessEnv = {
      PATH: `${sentinel}${path.delimiter}${path.dirname(process.execPath)}`,
      HOME: work,
      TMPDIR: work,
      LANG: 'C',
      GOAL_GEN_DISPOSABLE_OBSERVER: '1',
    };
    const run = await runBoundedArgv({
      argv: [process.execPath, goalGenBin(), 'acceptance', 'record', fixturePath, '--json'],
      cwd: work,
      env,
      timeoutMs: 20_000,
      outputLimit: RECORDER_OUTPUT_LIMIT,
    });
    if (run.spawnError !== undefined) {
      throw new ObservedFixtureError('RECORDER_INVOKE_FAILED', run.spawnError);
    }
    if (run.timedOut || run.stdoutTruncated || run.stderrTruncated) {
      throw new ObservedFixtureError(
        'RECORDER_INVOKE_FAILED',
        run.timedOut ? 'recorder subprocess exceeded deadline' : 'recorder subprocess output exceeded bound',
      );
    }
    if (existsSync(gitMarker) || commandMarkers.some((marker) => existsSync(marker))) {
      throw new ObservedFixtureError('RECORDER_INVOKE_FAILED', 'recorder invoked git or fixture command sentinel');
    }
    if (run.signal !== undefined || typeof run.exitStatus !== 'number') {
      throw new ObservedFixtureError(
        'RECORDER_INVOKE_FAILED',
        run.signal !== undefined
          ? `recorder subprocess killed by ${run.signal}`
          : 'recorder subprocess exited without a numeric status',
      );
    }
    let record: AcceptanceEvidenceRecord | undefined;
    if (run.exitStatus === 0 && run.stdout.trim() !== '') {
      try {
        record = JSON.parse(run.stdout) as AcceptanceEvidenceRecord;
      } catch {
        record = undefined;
      }
    }
    return { exit: run.exitStatus, stdout: run.stdout, stderr: run.stderr, record };
  } catch (err) {
    if (err instanceof ObservedFixtureError) throw err;
    throw new ObservedFixtureError(
      'RECORDER_INVOKE_FAILED',
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export interface ObserveTargetBoundCheckoutInput {
  readonly checkoutPath: string;
  readonly baseSha: string;
  readonly candidateCommit: string;
  readonly candidateTree: string;
  readonly requiredChecks: readonly TargetBoundRequiredCheck[];
  readonly roMounts: readonly string[];
  readonly targetRepository: string;
  readonly sandbox: SandboxAdapter;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly extraRoBinds?: readonly SandboxReadOnlyMount[];
  readonly safeEnv?: Readonly<Record<string, string | undefined>>;
  readonly recorderInvoker?: (fixture: Record<string, unknown>) => Promise<RecorderInvocation>;
}

function outcomeFromSandboxResult(
  check: TargetBoundRequiredCheck,
  preCheckTree: string,
  postCheckTree: string | undefined,
  leftover: string | undefined,
  run: SandboxResult,
): ObservedCheckOutcome {
  if (run.killReason === 'sandbox-unavailable') {
    return notRunRow(check, `never-launched: sandbox-unavailable: ${run.stderr || 'SANDBOX_UNAVAILABLE'}`);
  }
  if (run.killReason === 'spawn-error') {
    return notRunRow(check, `never-launched: spawn failed: ${run.spawnErrorMessage ?? 'spawn-error'}`);
  }

  const mutatedTrees = postCheckTree !== undefined && postCheckTree !== preCheckTree;
  const truncated = run.stdoutTruncated === true || run.stderrTruncated === true;
  const rawExitStatus = run.exitCode === null ? undefined : run.exitCode;
  const rawSignal = run.signal === null ? undefined : run.signal;
  const baseRow: ObservedCheckOutcome = {
    id: check.id,
    command: check.command,
    cwd: check.cwd,
    status: 'blocked',
    preCheckTree,
    postCheckTree,
    ...(run.killReason === 'timeout' ? { deadlineExceeded: true } : {}),
    ...(truncated ? { outputTruncated: true } : {}),
    ...(rawExitStatus !== undefined ? { rawExitStatus } : {}),
    ...(rawSignal !== undefined ? { rawSignal } : {}),
    ...(run.stdout !== '' ? { stdout: run.stdout } : {}),
    ...(run.stderr !== '' ? { stderr: run.stderr } : {}),
  };

  if (leftover !== undefined || mutatedTrees) {
    return {
      ...baseRow,
      reason: MUTATED_CANDIDATE_REASON,
      ...(rawSignal !== undefined ? { signal: rawSignal } : typeof rawExitStatus === 'number' ? { exitStatus: rawExitStatus } : {}),
    };
  }
  if (run.killReason === 'sandbox-error') {
    return { ...baseRow, reason: run.sandboxErrorMessage ?? 'sandbox-error' };
  }
  if (run.killReason === 'timeout') {
    return { ...baseRow, reason: 'deadline-exceeded', ...(rawSignal !== undefined ? { signal: rawSignal } : {}) };
  }
  if (run.killReason === 'cancel') {
    return { ...baseRow, reason: 'cancelled', ...(rawSignal !== undefined ? { signal: rawSignal } : {}) };
  }
  if (truncated) {
    return { ...baseRow, reason: 'output-truncated' };
  }
  if (postCheckTree === undefined) {
    return { ...baseRow, reason: 'missing post-check measurement' };
  }
  if (rawSignal !== undefined) {
    return { ...baseRow, signal: rawSignal, reason: `killed by ${rawSignal}` };
  }
  if (run.exitCode === 0) {
    return {
      id: check.id,
      command: check.command,
      cwd: check.cwd,
      status: 'passed',
      preCheckTree,
      postCheckTree,
      exitStatus: 0,
      ...(run.stdout !== '' ? { stdout: run.stdout } : {}),
      ...(run.stderr !== '' ? { stderr: run.stderr } : {}),
    };
  }
  return {
    id: check.id,
    command: check.command,
    cwd: check.cwd,
    status: 'failed',
    preCheckTree,
    postCheckTree,
    exitStatus: run.exitCode ?? 1,
    ...(run.stdout !== '' ? { stdout: run.stdout } : {}),
    ...(run.stderr !== '' ? { stderr: run.stderr } : {}),
  };
}

export async function observeTargetBoundCheckout(
  input: ObserveTargetBoundCheckoutInput,
): Promise<TargetBoundObservationResult> {
  const roMounts = [...new Set(input.roMounts.map(normalizeRoMountPath))].sort();
  const canonRepo = realpathSync(input.targetRepository);
  const canonCheckout = realpathSync(input.checkoutPath);

  const preRoMountsDigest = computeRoMountsProvenanceDigest(canonRepo, roMounts);
  const preFaults = collectPreconditionFaultsExcludingRoMounts(canonCheckout, roMounts);
  if (preFaults.length > 0) {
    return {
      baseRevision: input.baseSha,
      candidateCommit: input.candidateCommit,
      candidateTree: input.candidateTree,
      roMountsProvenanceDigest: preRoMountsDigest,
      roMountsMutated: false,
      checks: [],
      faults: preFaults,
      recorder: null,
    };
  }

  const trackedRoMounts = trackedRoMountsInCommit(canonCheckout, input.candidateCommit, roMounts);
  const mappedRoMounts: SandboxReadOnlyMount[] = roMounts.map((rel) => ({
    source: path.join(canonRepo, rel),
    target: path.join(canonCheckout, rel),
  }));

  const checks: ObservedCheckOutcome[] = [];
  let stopped = false;
  let stopReason = '';

  for (const check of input.requiredChecks) {
    if (stopped) {
      checks.push(notRunRow(check, `never-launched: ${stopReason}`));
      continue;
    }

    const checkCwd = path.resolve(canonCheckout, check.cwd);
    let canonCheckCwd: string | undefined;
    try {
      if (isSameOrInside(checkCwd, canonCheckout) && existsSync(checkCwd) && lstatSync(checkCwd).isDirectory()) {
        canonCheckCwd = realpathSync(checkCwd);
      }
    } catch {
      canonCheckCwd = undefined;
    }
    if (
      canonCheckCwd === undefined ||
      canonCheckCwd !== checkCwd ||
      !isSameOrInside(canonCheckCwd, canonCheckout) ||
      !statSync(canonCheckCwd).isDirectory()
    ) {
      checks.push(notRunRow(check, `never-launched: check cwd does not exist inside checkout: ${check.cwd}`));
      stopped = true;
      stopReason = 'stopped after a check could not be launched';
      continue;
    }

    let preCheckTree: string;
    try {
      preCheckTree = measureTreeExcludingRoMounts(canonCheckout, roMounts, trackedRoMounts);
    } catch (err) {
      checks.push(
        notRunRow(check, `never-launched: pre-measurement failed: ${err instanceof Error ? err.message : String(err)}`),
      );
      stopped = true;
      stopReason = 'stopped after pre-measurement failure';
      continue;
    }
    if (preCheckTree !== input.candidateTree) {
      checks.push({
        id: check.id,
        command: check.command,
        cwd: check.cwd,
        status: 'blocked',
        preCheckTree,
        reason: 'preCheckTree does not equal candidateTree',
      });
      stopped = true;
      stopReason = 'stopped after preCheckTree mismatch';
      continue;
    }

    const sandboxResult = await input.sandbox.runVerifier(
      {
        checkoutPath: canonCheckout,
        roMounts: mappedRoMounts,
        ...(input.extraRoBinds !== undefined ? { extraRoBinds: input.extraRoBinds } : {}),
        ...(input.safeEnv !== undefined ? { safeEnv: input.safeEnv } : {}),
      },
      {
        command: '/bin/sh',
        args: ['-c', check.command],
        cwd: canonCheckCwd,
        timeoutMs: input.timeoutMs,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
    );

    let postCheckTree: string | undefined;
    try {
      postCheckTree = measureTreeExcludingRoMounts(canonCheckout, roMounts, trackedRoMounts);
    } catch {
      postCheckTree = undefined;
    }
    const leftover = leftoverMutationReasonExcludingRoMounts(canonCheckout, roMounts);

    const outcome = outcomeFromSandboxResult(check, preCheckTree, postCheckTree, leftover, sandboxResult);
    checks.push(outcome);
    if (outcome.status === 'blocked' && outcome.reason === MUTATED_CANDIDATE_REASON) {
      stopped = true;
      stopReason = 'stopped after leftover mutation';
    } else if (outcome.status === 'not-run') {
      stopped = true;
      stopReason = 'stopped after a check could not be launched';
    }
  }

  let roMountsMutated = false;
  try {
    const postRoMountsDigest = computeRoMountsProvenanceDigest(canonRepo, roMounts);
    roMountsMutated = postRoMountsDigest !== preRoMountsDigest;
  } catch {
    roMountsMutated = true;
  }

  let recorder: RecorderInvocation | null = null;
  if (checks.length > 0 && recorderRepresentable(checks)) {
    const invokeRecorder = input.recorderInvoker ?? invokeTargetBoundRecorder;
    recorder = await invokeRecorder(
      buildTargetBoundRecorderFixture({
        baseSha: input.baseSha,
        candidateCommit: input.candidateCommit,
        candidateTree: input.candidateTree,
        requiredChecks: input.requiredChecks,
        outcomes: checks,
      }),
    );
  }

  return {
    baseRevision: input.baseSha,
    candidateCommit: input.candidateCommit,
    candidateTree: input.candidateTree,
    roMountsProvenanceDigest: preRoMountsDigest,
    roMountsMutated,
    checks,
    faults: [],
    recorder,
  };
}
