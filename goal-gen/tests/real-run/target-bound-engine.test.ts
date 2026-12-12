/**
 * TBX-R22–R27 / A5: the zero-spend fake-worker suite for the target-bound engine. The worker is an
 * in-process fake that edits the engine-owned checkout; the verifier runs the approved checks
 * through a mock sandbox (unconfined `sh -c`), so nothing here spawns `claude` or needs `bwrap`.
 * Covers single-attempt `verified`, reject → repair → `verified`, identical-failure loop stop,
 * cumulative `totalUsd`, cancel and wall-clock cleanup, worker failure, and zero candidate ref on
 * every failure path.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ledgers from '../../backend/src/real-run/target-bound-spend-ledger';
import { mintTargetBoundApprovalRecord, writeFileExclusive } from '../../backend/src/cli/run-approval';
import { RepositoryGoalRequestSchema } from '../../backend/src/contracts/request';
import {
  buildAttemptPrompt,
  runTargetBoundRun,
  type TargetBoundRunOutcome,
  type TargetBoundSpend,
} from '../../backend/src/real-run/target-bound-engine';
import type { TargetBoundWorker, TargetBoundWorkerInput, TargetBoundWorkerRun } from '../../backend/src/real-run/target-bound-worker';
import { BwrapSandboxAdapter } from '../../backend/src/sandbox/bwrap-sandbox-adapter';
import {
  createSandboxPreflightProof,
  type SandboxAdapter,
  type SandboxExecRequest,
  type SandboxResult,
  type VerifierSandboxProfile,
} from '../../backend/src/sandbox/types';
import {
  TARGET_BOUND_COMPLETE_MARKER,
  buildTargetBoundManifest,
  readPersistedTargetBoundBundle,
  reproduceTargetBoundBundle,
  type TargetBoundManifestInputs,
} from '../../backend/src/target-bound';
import { requestExecutionSample as rawRequestSample } from '../contracts/support/samples';

const ENGINE_VERSION = '0.4.0';

function git(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function mockSandbox(): SandboxAdapter {
  return {
    kind: 'mock-target-bound',
    async preflight() {
      return {
        ok: true,
        adapter: 'mock-target-bound',
        proof: createSandboxPreflightProof({ adapter: 'mock-target-bound', capabilities: { userns: true, pidns: true, netns: true } }),
      };
    },
    async runWorker() {
      throw new Error('the fake worker never uses runWorker');
    },
    async runVerifier(_profile: VerifierSandboxProfile, request: SandboxExecRequest): Promise<SandboxResult> {
      const res = spawnSync(request.command, [...request.args], { cwd: request.cwd, encoding: 'utf8', timeout: request.timeoutMs });
      return { exitCode: res.status ?? 1, signal: res.signal ?? null, stdout: res.stdout ?? '', stderr: res.stderr ?? '', killReason: 'none' };
    },
  };
}

type FakeStep = (input: TargetBoundWorkerInput) => Promise<Partial<TargetBoundWorkerRun> | void> | Partial<TargetBoundWorkerRun> | void;

/** A fake worker scripted per attempt; records every input it saw. */
function fakeWorker(steps: FakeStep[]): TargetBoundWorker & { inputs: TargetBoundWorkerInput[] } {
  const inputs: TargetBoundWorkerInput[] = [];
  return {
    inputs,
    async run(input) {
      inputs.push(input);
      const startedAt = new Date().toISOString();
      const step = steps[input.attemptIndex - 1];
      if (step === undefined) throw new Error(`unexpected attempt ${input.attemptIndex}`);
      const override = (await step(input)) ?? {};
      return { status: 'succeeded', costUsd: 0.1, turns: 4, durationMs: 1000, stderr: '', startedAt, endedAt: new Date().toISOString(), ...override };
    },
  };
}

const writeApp = (value: string, extra?: (checkout: string) => Promise<void>): FakeStep => async (input) => {
  await writeFile(path.join(input.checkoutPath, 'src', 'app.ts'), `export const v = ${value};\n`, 'utf8');
  if (extra) await extra(input.checkoutPath);
};

const cleanups: string[] = [];
afterEach(async () => {
  for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Setup = {
  tempDir: string;
  targetRepo: string;
  baseSha: string;
  stateDir: string;
  approvalPath: string;
  approvalId: string;
  bundleDir: string;
  spendLedgerPath: string;
  manifestInputs: TargetBoundManifestInputs;
};

async function setup(overrides: Partial<TargetBoundManifestInputs> = {}): Promise<Setup> {
  const tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-engine-')));
  cleanups.push(tempDir);
  const targetRepo = path.join(tempDir, 'target');
  await mkdir(path.join(targetRepo, 'src'), { recursive: true });
  await mkdir(path.join(targetRepo, 'deps'), { recursive: true });
  await writeFile(path.join(targetRepo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  await writeFile(path.join(targetRepo, 'deps', 'lib.txt'), 'dep-v1\n', 'utf8');
  await writeFile(
    path.join(targetRepo, 'check.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "const src = readFileSync('src/app.ts', 'utf8');",
      "if (!src.includes('v = 2;')) { console.error(`expected v = 2, got: ${src.trim()}`); process.exit(1); }",
      "console.log('ok');",
      '',
    ].join('\n'),
    'utf8',
  );
  git(targetRepo, ['init', '-q']);
  git(targetRepo, ['add', 'src', 'check.mjs']);
  git(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  const baseSha = git(targetRepo, ['rev-parse', 'HEAD']);

  const bundleDir = path.join(tempDir, 'bundle');
  const spendLedgerPath = path.join(tempDir, 'spend.jsonl');
  const request = RepositoryGoalRequestSchema.parse({ ...rawRequestSample, target: { repository: targetRepo } });
  const manifestInputs: TargetBoundManifestInputs = {
    engineVersion: ENGINE_VERSION,
    request,
    baseSha,
    milestonePrompt: 'Set v to 2 in src/app.ts.',
    allowedPaths: ['src/**'],
    requiredChecks: [{ id: 'value', command: `${JSON.stringify(process.execPath)} check.mjs`, cwd: '.' }],
    roMounts: ['deps'],
    maxAttempts: 3,
    allowedTools: ['Read(./**)', 'Edit(./src/**)', 'Bash(node *)'],
    maxTurns: 12,
    perActionUsd: 0.5,
    totalUsd: 1.5,
    authMode: 'subscription',
    bundleDir,
    spendLedgerPath,
    ...overrides,
  };
  const manifest = buildTargetBoundManifest(manifestInputs);
  const record = mintTargetBoundApprovalRecord(manifest);
  const approvalPath = path.join(tempDir, 'approval.json');
  await writeFileExclusive(approvalPath, `${JSON.stringify(record, null, 2)}\n`);
  return { tempDir, targetRepo, baseSha, stateDir: path.join(tempDir, 'state'), approvalPath, approvalId: record.approvalId, bundleDir, spendLedgerPath, manifestInputs };
}

function run(s: Setup, worker: TargetBoundWorker, extra: Partial<Parameters<typeof runTargetBoundRun>[0]> = {}): Promise<TargetBoundRunOutcome> {
  return runTargetBoundRun({
    manifestInputs: s.manifestInputs,
    approvalPath: s.approvalPath,
    sandbox: mockSandbox(),
    workerFactory: () => worker,
    env: { HOME: s.tempDir },
    stateDir: s.stateDir,
    ...extra,
  });
}

function candidateRef(s: Setup): string {
  return `refs/heads/goal-gen/candidate/${s.approvalId}`;
}

function refExists(s: Setup): boolean {
  return spawnSync('git', ['-C', s.targetRepo, 'show-ref', '--verify', '--quiet', candidateRef(s)]).status === 0;
}

function snapshot(s: Setup): { head: string; index: Buffer; status: string } {
  return {
    head: git(s.targetRepo, ['rev-parse', 'HEAD']),
    index: readFileSync(path.join(s.targetRepo, '.git', 'index')),
    status: git(s.targetRepo, ['status', '--porcelain']),
  };
}

function ledger(s: Setup): Array<Record<string, unknown>> {
  if (!existsSync(s.spendLedgerPath)) return [];
  return readFileSync(s.spendLedgerPath, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function reservationsLeft(s: Setup): string[] {
  return readdirSync(s.tempDir).filter((name) => name.endsWith('.goal-gen-reserved'));
}

/** Look for the actual ledger, independently of descriptor numbers reused by other operations. */
function ledgerOpen(s: Setup): boolean {
  return readdirSync('/proc/self/fd').some((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === s.spendLedgerPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  });
}

describe('target-bound engine: fake-worker repair loop (TBX-R22–R27)', () => {
  it('single attempt: verified, publishes a non-force candidate ref and leaves HEAD, index and worktree alone', async () => {
    const s = await setup({ maxAttempts: 1 });
    const before = snapshot(s);
    const spends: TargetBoundSpend[] = [];
    const worker = fakeWorker([
      writeApp('2', async (checkout) => {
        // Out-of-scope residue (a cache) is stripped from the candidate, never fatal (TBX-R17).
        await mkdir(path.join(checkout, '.cache'), { recursive: true });
        await writeFile(path.join(checkout, '.cache', 'tsbuildinfo'), 'cache\n', 'utf8');
      }),
    ]);
    const outcome = await run(s, worker, { onSpend: (spend) => spends.push(spend) });

    expect(outcome.kind).toBe('verified');
    if (outcome.kind !== 'verified') return;
    expect(outcome.targetRepositoryHonored).toBe(true);
    expect(outcome.candidateBranch).toBe(candidateRef(s));
    expect(git(s.targetRepo, ['rev-parse', candidateRef(s)])).toBe(outcome.candidateCommit);
    expect(git(s.targetRepo, ['rev-parse', `${outcome.candidateCommit}^`])).toBe(s.baseSha);
    expect(git(s.targetRepo, ['show', `${outcome.candidateCommit}:src/app.ts`])).toBe('export const v = 2;');
    expect(git(s.targetRepo, ['diff', '--name-only', s.baseSha, outcome.candidateCommit])).toBe('src/app.ts');
    expect(outcome.outOfScopeChanges).toEqual(['.cache/tsbuildinfo']);
    expect(snapshot(s)).toEqual(before);

    expect(worker.inputs).toHaveLength(1);
    expect(worker.inputs[0]!.maxBudgetUsd).toBe(0.5);
    expect(worker.inputs[0]!.prompt).toContain('Set v to 2 in src/app.ts.');
    expect(worker.inputs[0]!.prompt).toContain('Do not chain commands');
    // The checkout is engine-owned and gone once the run ends (TBX-R14, R27).
    expect(worker.inputs[0]!.checkoutPath.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(existsSync(worker.inputs[0]!.checkoutPath)).toBe(false);

    expect(spends).toEqual([{ attemptIndex: 1, costUsd: 0.1, turns: 4, durationMs: 1000, exitClass: 'success' }]);
    expect(ledger(s)).toMatchObject([{ schemaVersion: 'yellow-goal/target-bound-spend/v1', approvalId: s.approvalId, attemptIndex: 1, costUsd: 0.1, exitClass: 'success' }]);

    expect(existsSync(path.join(s.bundleDir, TARGET_BOUND_COMPLETE_MARKER))).toBe(true);
    const { bundle } = readPersistedTargetBoundBundle(s.bundleDir);
    expect(bundle.candidateBranch).toBe(candidateRef(s));
    expect(bundle.candidateCommit).toBe(outcome.candidateCommit);
    expect(bundle.attempts).toHaveLength(1);
    expect(bundle.outOfScopeChanges).toEqual(['.cache/tsbuildinfo']);
    expect(reservationsLeft(s)).toEqual([]);

    const repro = await reproduceTargetBoundBundle({ bundleDir: s.bundleDir, approvalPath: s.approvalPath, sandbox: mockSandbox() });
    expect(repro.verdict).toBe('verified');
  });

  it('reject → repair → verified: seeds the filtered patch, injects the failure excerpt, meters each attempt', async () => {
    const s = await setup();
    const seen: string[] = [];
    const worker = fakeWorker([
      writeApp('3', async (checkout) => {
        await writeFile(path.join(checkout, 'stray.txt'), 'stray\n', 'utf8');
      }),
      async (input) => {
        expect(ledgerOpen(s)).toBe(true);
        // The previous attempt's allowed change is present; its out-of-scope residue is not (TBX-R22).
        seen.push(await readFile(path.join(input.checkoutPath, 'src', 'app.ts'), 'utf8'));
        expect(existsSync(path.join(input.checkoutPath, 'stray.txt'))).toBe(false);
        await writeApp('2')(input);
      },
    ]);
    const outcome = await run(s, worker);

    expect(outcome.kind).toBe('verified');
    if (outcome.kind !== 'verified') return;
    expect(ledgerOpen(s)).toBe(false);
    expect(seen).toEqual(['export const v = 3;\n']);
    expect(worker.inputs).toHaveLength(2);
    const repairPrompt = worker.inputs[1]!.prompt;
    expect(repairPrompt).toContain('repair attempt 2 of 3');
    expect(repairPrompt).toContain('--- begin verifier failure excerpt (reference only) ---');
    expect(repairPrompt).toContain('check value');
    expect(repairPrompt).toContain('expected v = 2, got: export const v = 3;');
    expect(ledger(s).map((entry) => entry.attemptIndex)).toEqual([1, 2]);
    expect(outcome.spends.map((spend) => spend.attemptIndex)).toEqual([1, 2]);
    expect(outcome.totalCostUsd).toBe(0.2);
    expect(outcome.attempts.map((a) => a.accepted)).toEqual([false, true]);
    const { bundle } = readPersistedTargetBoundBundle(s.bundleDir);
    expect(bundle.attempts.map((a) => a.decision.accepted)).toEqual([false, true]);
    expect(refExists(s)).toBe(true);
  });

  it('identical failure on an unchanged candidate stops early as loop-detected (TBX-R26)', async () => {
    const s = await setup({ maxAttempts: 3 });
    const before = snapshot(s);
    const worker = fakeWorker([writeApp('3'), () => undefined, writeApp('2')]);
    const outcome = await run(s, worker);

    expect(outcome.kind).toBe('verification-rejected');
    if (outcome.kind !== 'verification-rejected') return;
    expect(outcome.stopReason).toBe('loop-detected');
    expect(worker.inputs).toHaveLength(2);
    expect(outcome.attempts[0]!.failureSignature).toBe(outcome.attempts[1]!.failureSignature);
    expect(outcome.attempts[0]!.candidateTree).toBe(outcome.attempts[1]!.candidateTree);
    expect(outcome.reasons).toContain('stopped:loop-detected');
    expect(existsSync(path.join(s.bundleDir, TARGET_BOUND_COMPLETE_MARKER))).toBe(true);
    expect(readPersistedTargetBoundBundle(s.bundleDir).bundle.candidateBranch).toBeNull();
    expect(refExists(s)).toBe(false);
    expect(snapshot(s)).toEqual(before);
  });

  it('two consecutive empty patches stop as loop-detected', async () => {
    const s = await setup({ maxAttempts: 3 });
    const worker = fakeWorker([() => undefined, () => undefined, writeApp('2')]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('verification-rejected');
    if (outcome.kind !== 'verification-rejected') return;
    expect(outcome.stopReason).toBe('loop-detected');
    expect(worker.inputs).toHaveLength(2);
  });

  it('uses every attempt and ends verification-rejected when the failure keeps changing', async () => {
    const s = await setup({ maxAttempts: 2 });
    const worker = fakeWorker([writeApp('3'), writeApp('4')]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('verification-rejected');
    if (outcome.kind !== 'verification-rejected') return;
    expect(outcome.stopReason).toBe('max-attempts');
    expect(worker.inputs).toHaveLength(2);
    expect(refExists(s)).toBe(false);
  });

  it('enforces cumulative totalUsd: min(perActionUsd, remaining) per attempt, no spawn once spent (TBX-R23)', async () => {
    const s = await setup({ maxAttempts: 3, perActionUsd: 0.6, totalUsd: 1 });
    const worker = fakeWorker([
      async (input) => {
        await writeApp('3')(input);
        return { costUsd: 0.6 };
      },
      async (input) => {
        await writeApp('4')(input);
        return { costUsd: 0.4 };
      },
      writeApp('2'),
    ]);
    const outcome = await run(s, worker);

    expect(worker.inputs.map((i) => i.maxBudgetUsd)).toEqual([0.6, 0.4]);
    expect(outcome.kind).toBe('verification-rejected');
    if (outcome.kind !== 'verification-rejected') return;
    expect(outcome.stopReason).toBe('budget-exhausted');
    expect(outcome.totalCostUsd).toBe(1);
    expect(ledger(s)).toHaveLength(2);
    expect(refExists(s)).toBe(false);
  });

  it('a worker failure ends the run with no repair attempt, no bundle and no candidate ref (TBX-R25)', async () => {
    const s = await setup({ maxAttempts: 3 });
    const worker = fakeWorker([async (input) => {
      await writeApp('2')(input);
      return { status: 'failed', failureClass: 'max-turns', costUsd: 0.2 };
    }]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('max-turns');
    expect(outcome.attemptIndex).toBe(1);
    expect(worker.inputs).toHaveLength(1);
    expect(ledger(s)).toMatchObject([{ attemptIndex: 1, costUsd: 0.2, exitClass: 'max-turns' }]);
    expect(existsSync(s.bundleDir)).toBe(false);
    expect(refExists(s)).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
  });

  it('a runtime sandbox refusal consumes the approval but never meters an unstarted worker', async () => {
    const s = await setup();
    const spends: TargetBoundSpend[] = [];
    const worker = fakeWorker([() => ({
      status: 'failed', failureClass: 'spawn-error', spawned: false, stderr: 'sandbox-unavailable',
      costUsd: undefined, turns: undefined, durationMs: undefined,
    })]);
    const result = await run(s, worker, { onSpend: (spend) => spends.push(spend) });
    expect(result).toMatchObject({
      kind: 'worker-failed', reason: 'spawn-error', evidence: { spawned: false }, spends: [], attemptIndex: 1,
    });
    expect(spends).toEqual([]);
    expect(existsSync(s.spendLedgerPath)).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
    expect(await run(s, worker)).toMatchObject({ kind: 'refused', code: 'APPROVAL_CONSUMED' });
    expect(worker.inputs).toHaveLength(1);
  });

  it.each(['unavailable', 'uncertain', 'threw'] as const)('a repair that is %s accounts only for possible spawns', async (mode) => {
    const s = await setup();
    const spends: TargetBoundSpend[] = [];
    const worker = fakeWorker([writeApp('3'), () => {
      if (mode === 'threw') throw new Error('worker disconnected');
      return {
        status: 'failed', failureClass: 'spawn-error', costUsd: undefined, turns: undefined, durationMs: undefined,
        ...(mode === 'unavailable' ? { spawned: false as const } : {}),
      };
    }]);
    const outcome = await run(s, worker, { onSpend: (spend) => spends.push(spend) });
    expect(outcome).toMatchObject({ kind: 'worker-failed', attemptIndex: 2, totalCostUsd: 0.1, spends });
    const expected = [
      { attemptIndex: 1, costUsd: 0.1, exitClass: 'success' },
      ...(mode === 'unavailable' ? [] : [
        { attemptIndex: 2, costUsd: null, turns: null, exitClass: mode === 'threw' ? 'engine-error' : 'spawn-error' },
      ]),
    ];
    expect(spends).toMatchObject(expected);
    expect(ledger(s)).toMatchObject(expected);
    expect(ledgerOpen(s)).toBe(false);
    expect(worker.inputs).toHaveLength(2);
    expect(refExists(s)).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
  });

  it('closes the held ledger and reservations even when the spend observer throws', async () => {
    const s = await setup();
    const result = await run(s, fakeWorker([writeApp('2')]), { onSpend: () => { throw new Error('observer failed'); } });
    expect(result).toMatchObject({ kind: 'worker-failed', reason: 'engine-error', evidence: { stage: 'onSpend' } });
    expect(ledger(s)).toMatchObject([{ costUsd: 0.1 }]);
    expect(ledgerOpen(s)).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
  });

  it('a close failure retains accounting and stops before publication', async () => {
    const s = await setup();
    const open = ledgers.openTargetBoundSpendLedger;
    const spy = vi.spyOn(ledgers, 'openTargetBoundSpendLedger').mockImplementationOnce((file) => {
      const ledger = open(file);
      const close = ledger.close;
      vi.spyOn(ledger, 'close').mockImplementationOnce(() => { close(); throw new Error('delayed I/O failure'); });
      return ledger;
    });
    try {
      const result = await run(s, fakeWorker([writeApp('2')]));
      expect(result).toMatchObject({
        kind: 'worker-failed', reason: 'evidence-write-failed', evidence: { stage: 'ledger-close' },
        spends: [{ attemptIndex: 1, costUsd: 0.1 }],
      });
      expect(ledgerOpen(s)).toBe(false);
      expect(existsSync(s.bundleDir)).toBe(false);
      expect(refExists(s)).toBe(false);
      expect(reservationsLeft(s)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a contradictory pre-launch flag cannot hide unmetered success', async () => {
    const s = await setup();
    const result = await run(s, fakeWorker([() => ({
      status: 'succeeded', spawned: false, failureClass: 'spawn-error',
      costUsd: undefined, turns: undefined, durationMs: undefined,
    })]));
    expect(result).toMatchObject({ kind: 'worker-failed', reason: 'cost-unmetered' });
    expect(ledger(s)).toMatchObject([{ exitClass: 'cost-unmetered', costUsd: null }]);
  });

  it('a succeeded result without a cost is unmetered and fails closed', async () => {
    const s = await setup({ maxAttempts: 1 });
    const worker = fakeWorker([async (input) => {
      await writeApp('2')(input);
      return { status: 'succeeded', costUsd: undefined };
    }]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('cost-unmetered');
    expect(ledger(s)).toMatchObject([{ costUsd: null, exitClass: 'cost-unmetered' }]);
    expect(refExists(s)).toBe(false);
  });

  it('a reported cost above the attempt budget fails closed as budget and is still ledgered', async () => {
    const s = await setup({ maxAttempts: 1 });
    const worker = fakeWorker([async (input) => {
      await writeApp('2')(input);
      return { status: 'succeeded', costUsd: input.maxBudgetUsd + 0.01 };
    }]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('budget');
    expect(ledger(s)).toMatchObject([{ exitClass: 'budget' }]);
    expect(existsSync(s.bundleDir)).toBe(false);
    expect(refExists(s)).toBe(false);
  });

  it('cancel during the worker kills the attempt and removes the checkout and reservations', async () => {
    const s = await setup({ maxAttempts: 3 });
    const controller = new AbortController();
    let checkoutPath = '';
    const worker = fakeWorker([
      (input) =>
        new Promise((resolve) => {
          checkoutPath = input.checkoutPath;
          input.signal.addEventListener('abort', () => resolve({ status: 'cancelled', failureClass: 'cancel', costUsd: 0.05 }), { once: true });
          controller.abort();
        }),
    ]);
    const outcome = await run(s, worker, { signal: controller.signal });
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('cancel');
    expect(ledger(s)).toMatchObject([{ exitClass: 'cancel', costUsd: 0.05 }]);
    expect(ledgerOpen(s)).toBe(false);
    expect(worker.inputs).toHaveLength(1);
    expect(existsSync(checkoutPath)).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
    expect(refExists(s)).toBe(false);
  });

  it('wall-clock expiry from consumption ends the run as wall-clock', async () => {
    const s = await setup({ maxAttempts: 3, runWallClockMs: 200 });
    const worker = fakeWorker([
      (input) =>
        new Promise((resolve) => {
          input.signal.addEventListener('abort', () => resolve({ status: 'cancelled', failureClass: 'cancel', costUsd: 0.05 }), { once: true });
        }),
    ]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('wall-clock');
    expect(ledger(s)).toMatchObject([{ exitClass: 'wall-clock' }]);
    expect(refExists(s)).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
  });

  it('a cancel before consumption refuses and leaves the approval usable', async () => {
    const s = await setup();
    const controller = new AbortController();
    controller.abort();
    const worker = fakeWorker([writeApp('2')]);
    const refusedOutcome = await run(s, worker, { signal: controller.signal });
    expect(refusedOutcome).toMatchObject({ kind: 'refused', code: 'RUN_CANCELLED', approvalId: s.approvalId });
    expect(worker.inputs).toHaveLength(0);

    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('verified');
  });

  it('a reservation that fails after consumption is a failed consumed run, not a refusal', async () => {
    const s = await setup({ maxAttempts: 1 });
    await writeFile(`${s.bundleDir}.goal-gen-reserved`, 'held by another run\n', 'utf8');
    const worker = fakeWorker([writeApp('2')]);
    const started: string[] = [];
    const outcome = await run(s, worker, { onStarted: (info) => started.push(info.approvalId) });
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(started).toEqual([outcome.approvalId]);
    expect(outcome.reason).toBe('evidence-destination-refused');
    expect(outcome.evidence).toMatchObject({ stage: 'reserve-evidence' });
    expect(outcome.approvalId).toMatch(/\S/);
    expect(outcome.spends).toEqual([]);
    expect(worker.inputs).toHaveLength(0);
    expect(refExists(s)).toBe(false);
  });

  it('an existing candidate ref fails before any spawn (CANDIDATE_REF_EXISTS)', async () => {
    const s = await setup();
    git(s.targetRepo, ['update-ref', candidateRef(s), s.baseSha]);
    const worker = fakeWorker([writeApp('2')]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('candidate-publish-failed');
    expect(outcome.evidence.code).toBe('CANDIDATE_REF_EXISTS');
    expect(worker.inputs).toHaveLength(0);
    expect(git(s.targetRepo, ['rev-parse', candidateRef(s)])).toBe(s.baseSha);
  });

  it('an out-of-band HEAD change in the target repository fails closed with no candidate ref (TBX-R15)', async () => {
    const s = await setup({ maxAttempts: 1 });
    const worker = fakeWorker([async (input) => {
      await writeApp('2')(input);
      git(s.targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '--allow-empty', '-m', 'out of band']);
    }]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('source-mutated');
    expect(refExists(s)).toBe(false);
    expect(existsSync(s.bundleDir)).toBe(false);
  });

  it('a failure after the ref is created rolls the ref back and leaves no COMPLETE marker (TBX-R27 step 4)', async () => {
    const s = await setup({ maxAttempts: 1 });
    const worker = fakeWorker([writeApp('2')]);
    let sawRef = false;
    const outcome = await run(s, worker, {
      onCandidatePublished: () => {
        sawRef = refExists(s);
        throw new Error('simulated COMPLETE write failure');
      },
    });
    expect(sawRef).toBe(true);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('evidence-destination-refused');
    expect(outcome.evidence.candidateRefRolledBack).toBe(true);
    expect(outcome).not.toHaveProperty('candidateCommit');
    expect(refExists(s)).toBe(false);
    expect(existsSync(path.join(s.bundleDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(s.bundleDir, TARGET_BOUND_COMPLETE_MARKER))).toBe(false);
    await expect(reproduceTargetBoundBundle({ bundleDir: s.bundleDir, approvalPath: s.approvalPath, sandbox: mockSandbox() })).rejects.toMatchObject({
      code: 'BUNDLE_INCOMPLETE',
    });
  });

  it('never reports a candidate when finalization and rollback both fail', async () => {
    const s = await setup({ maxAttempts: 1 });
    const ref = candidateRef(s);
    const outcome = await run(s, fakeWorker([writeApp('2')]), {
      onCandidatePublished: ({ candidateCommit }) => {
        // A concurrent move means compare-and-delete must leave the new value alone.
        git(s.targetRepo, ['update-ref', ref, s.baseSha, candidateCommit]);
        throw new Error('interrupted before COMPLETE');
      },
    });
    expect(outcome).toMatchObject({
      kind: 'worker-failed', reason: 'evidence-destination-refused',
      evidence: { bundleComplete: false, candidateRefRolledBack: false, leftoverCandidateRef: ref },
    });
    expect(outcome).not.toHaveProperty('candidateCommit');
    expect(outcome).not.toHaveProperty('candidateBranch');
    expect(git(s.targetRepo, ['rev-parse', ref])).toBe(s.baseSha);
    expect(existsSync(path.join(s.bundleDir, TARGET_BOUND_COMPLETE_MARKER))).toBe(false);
    await expect(reproduceTargetBoundBundle({
      bundleDir: s.bundleDir, approvalPath: s.approvalPath, sandbox: mockSandbox(),
    })).rejects.toMatchObject({ code: 'BUNDLE_INCOMPLETE' });
    expect(reservationsLeft(s)).toEqual([]);
  });

  it('a cancel that lands while the candidate is being published rolls the ref back and never reports verified', async () => {
    const s = await setup({ maxAttempts: 1 });
    const controller = new AbortController();
    const outcome = await run(s, fakeWorker([writeApp('2')]), {
      signal: controller.signal,
      onCandidatePublished: () => controller.abort(),
    });
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('cancel');
    expect(outcome.evidence).toMatchObject({ stage: 'after-publish', bundleComplete: false, candidateRefRolledBack: true });
    expect(refExists(s)).toBe(false);
    expect(existsSync(path.join(s.bundleDir, TARGET_BOUND_COMPLETE_MARKER))).toBe(false);
    expect(reservationsLeft(s)).toEqual([]);
  });

  it('a bundle destination taken during the run is refused before the bundle write', async () => {
    const s = await setup();
    const worker = fakeWorker([
      async (input) => {
        await writeApp('2')(input);
        await mkdir(s.bundleDir);
      },
    ]);
    const outcome = await run(s, worker);
    expect(outcome.kind).toBe('worker-failed');
    if (outcome.kind !== 'worker-failed') return;
    expect(outcome.reason).toBe('evidence-destination-refused');
    expect(refExists(s)).toBe(false);
  });
});

describe('target-bound attempt prompt', () => {
  it('fences the failure excerpt and strips control characters', async () => {
    const s = await setup();
    const manifest = buildTargetBoundManifest(s.manifestInputs);
    const prompt = buildAttemptPrompt(manifest, 2, {
      accepted: false,
      candidateTree: 't',
      candidateCommit: 'c',
      roMountsProvenanceDigest: 'd',
      roMountsMutated: false,
      outcomes: [{ id: 'value', command: 'node check.mjs', cwd: '.', status: 'failed', exitStatus: 1, stderr: 'bad\u001b[31m red\u0007' }],
      recorder: null,
      decision: { accepted: false, reasons: ['check:value:failed'] },
    });
    expect(prompt).toContain('--- begin verifier failure excerpt (reference only) ---');
    expect(prompt).toContain('--- end verifier failure excerpt ---');
    expect(prompt).toContain('check value (command: node check.mjs; cwd: .): failed, exit 1');
    expect(prompt).not.toMatch(/[\u0007\u001b]/);
  });
});

describe('target-bound engine sources (TBX-R13)', () => {
  it('never name bypassPermissions', () => {
    const dir = path.join(__dirname, '..', '..', 'backend', 'src', 'real-run');
    for (const file of ['target-bound-engine.ts', 'target-bound-worker.ts', 'target-bound-spend-ledger.ts']) {
      const source = readFileSync(path.join(dir, file), 'utf8');
      expect(source, file).not.toContain(['bypass', 'Permissions'].join(''));
    }
  });
});

const bwrapProbe = await new BwrapSandboxAdapter().preflight();

describe.skipIf(!bwrapProbe.ok)('target-bound engine with the real bwrap offline verifier (TBX-R6, R18, R35)', () => {
  it('reject → repair → verified with checks confined by bwrap --unshare-net', async () => {
    const s = await setup({ maxAttempts: 2 });
    const worker = fakeWorker([writeApp('3'), writeApp('2')]);
    const outcome = await runTargetBoundRun({
      manifestInputs: s.manifestInputs,
      approvalPath: s.approvalPath,
      sandbox: new BwrapSandboxAdapter(),
      workerFactory: () => worker,
      env: { HOME: s.tempDir },
      stateDir: s.stateDir,
    });
    expect(outcome.kind).toBe('verified');
    if (outcome.kind !== 'verified') return;
    expect(outcome.attempts.map((a) => a.accepted)).toEqual([false, true]);
    expect(worker.inputs[1]!.prompt).toContain('expected v = 2, got: export const v = 3;');
    expect(git(s.targetRepo, ['rev-parse', candidateRef(s)])).toBe(outcome.candidateCommit);
  });
});
