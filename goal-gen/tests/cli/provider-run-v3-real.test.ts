/**
 * TBX-R29/R30: the Protocol v3 target-bound run surface — event order and payloads (multi-attempt
 * `run.spend`, `candidateCommit`/`candidateBranch` on `verified` only), refusals that emit nothing
 * on stdout, `--yes` and the legacy executor as usage errors, and static isolation from the legacy
 * engines. The worker is an in-process fake that edits the engine-owned checkout; the verifier runs
 * through a mock sandbox (unconfined `spawnSync`), so nothing here spawns `claude` or needs `bwrap`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../backend/src/cli/index';
import { parseRunInvocation } from '../../backend/src/cli/protocol-run-options';
import { runProviderV3Real, type ProviderRunV3RealOptions } from '../../backend/src/cli/provider-run-v3-real';
import { mintTargetBoundApprovalRecord, writeFileExclusive } from '../../backend/src/cli/run-approval';
import { approvalMarkerPath } from '../../backend/src/cli/run-approval-verifier';
import { PROTOCOL_STDOUT_MAX_EVENT_BYTES } from '../../backend/src/events/protocol-stdout-writer';
import * as engine from '../../backend/src/real-run/target-bound-engine';
import * as targetBound from '../../backend/src/target-bound';
import { RunEventSchema } from '../../backend/src/contracts/run-event';
import { RepositoryGoalRequestSchema } from '../../backend/src/contracts/request';
import type { TargetBoundWorker, TargetBoundWorkerInput } from '../../backend/src/real-run/target-bound-worker';
import { createSandboxPreflightProof, type SandboxAdapter, type SandboxExecRequest, type SandboxResult } from '../../backend/src/sandbox/types';
import { buildTargetBoundManifest } from '../../backend/src/target-bound';
import { readArtifactVersion } from '../../backend/src/cli/artifact-version';
import { targetBoundManifestInputsFromFlags } from '../../backend/src/cli/run-manifest-command';
import { requestExecutionSample as rawRequestSample } from '../contracts/support/samples';

const packageRoot = path.join(__dirname, '..', '..');

function git(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function mockSandbox(): SandboxAdapter {
  return {
    kind: 'mock-v3',
    async preflight() {
      return { ok: true, adapter: 'mock-v3', proof: createSandboxPreflightProof({ adapter: 'mock-v3', capabilities: { userns: true, pidns: true, netns: true } }) };
    },
    async runWorker() {
      throw new Error('the fake worker never uses runWorker');
    },
    async runVerifier(_profile, request: SandboxExecRequest): Promise<SandboxResult> {
      const res = spawnSync(request.command, [...request.args], { cwd: request.cwd, encoding: 'utf8', timeout: request.timeoutMs });
      return { exitCode: res.status ?? 1, signal: res.signal ?? null, stdout: res.stdout ?? '', stderr: res.stderr ?? '', killReason: 'none' };
    },
  };
}

/** Writes `v = <value>` per attempt (`'error'` reports an error result instead). */
function fakeWorker(values: Array<number | 'error'>): TargetBoundWorker & { inputs: TargetBoundWorkerInput[] } {
  const inputs: TargetBoundWorkerInput[] = [];
  return {
    inputs,
    async run(input) {
      inputs.push(input);
      const startedAt = new Date().toISOString();
      const value = values[input.attemptIndex - 1];
      if (value === undefined) throw new Error(`unexpected attempt ${input.attemptIndex}`);
      const base = { costUsd: 0.1, turns: 4, durationMs: 1000, startedAt };
      if (value === 'error') return { ...base, status: 'failed', failureClass: 'error-result', stderr: 'boom', endedAt: new Date().toISOString() };
      await writeFile(path.join(input.checkoutPath, 'src', 'app.ts'), `export const v = ${value};\n`, 'utf8');
      return { ...base, status: 'succeeded', stderr: '', endedAt: new Date().toISOString() };
    },
  };
}

type Fixture = { dir: string; repo: string; baseSha: string; requestPath: string; approvalPath: string; stateDir: string; bundleDir: string; ledger: string };
let fx: Fixture;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

async function createFixture(): Promise<Fixture> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-v3-')));
  const repo = path.join(dir, 'target');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  await writeFile(
    path.join(repo, 'check.mjs'),
    "import { readFileSync } from 'node:fs';\nif (!readFileSync('src/app.ts', 'utf8').includes('v = 2;')) { console.error('expected v = 2'); process.exit(1); }\n",
    'utf8',
  );
  git(repo, ['init', '-q']);
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  const requestPath = path.join(dir, 'request.json');
  await writeFile(requestPath, JSON.stringify({ ...rawRequestSample, target: { repository: repo } }), 'utf8');
  return {
    dir, repo, baseSha: git(repo, ['rev-parse', 'HEAD']), requestPath, approvalPath: path.join(dir, 'approval.json'),
    stateDir: path.join(dir, 'state'), bundleDir: path.join(dir, 'bundle'), ledger: path.join(dir, 'spend.jsonl'),
  };
}

function manifestArgs(f: Fixture, extra: string[] = []): string[] {
  return [
    '--base-sha', f.baseSha, '--prompt', 'Set v to 2 in src/app.ts.', '--allowed-path', 'src/**',
    '--required-check', JSON.stringify({ id: 'value', command: `${JSON.stringify(process.execPath)} check.mjs`, cwd: '.' }),
    '--max-attempts', '3', '--max-turns', '8', '--per-action-usd', '0.5', '--total-usd', '1.5', '--auth-mode', 'subscription',
    '--allowed-tool', 'Read(./**)', '--allowed-tool', 'Edit(./src/**)', '--bundle-dir', f.bundleDir, '--spend-ledger', f.ledger, ...extra,
  ];
}

function argv(extra: string[] = []): string[] {
  return [fx.requestPath, '--protocol', 'v3', '--executor', 'agx-claude-code', ...manifestArgs(fx), '--approval', fx.approvalPath, ...extra];
}

/** Mints the approval for this fixture's flags the way `run approve` would, minus the TTY ceremony. */
async function mintApproval(): Promise<string> {
  const invocation = parseRunInvocation(argv());
  if (invocation.mode !== 'provider-v3-real') throw new Error('unreachable');
  const request = RepositoryGoalRequestSchema.parse({ ...rawRequestSample, target: { repository: fx.repo } });
  const inputs = targetBoundManifestInputsFromFlags(invocation.manifestFlags, request, await readArtifactVersion(), fx.baseSha);
  const record = mintTargetBoundApprovalRecord(buildTargetBoundManifest(inputs));
  await writeFileExclusive(fx.approvalPath, `${JSON.stringify(record, null, 2)}\n`);
  return record.approvalId;
}

function run(worker: TargetBoundWorker, overrides: ProviderRunV3RealOptions = {}): Promise<number> {
  return runProviderV3Real(parseRunInvocation(argv()) as never, {
    sandbox: mockSandbox(), workerFactory: () => worker, env: {}, stateDir: fx.stateDir, ...overrides,
  });
}

beforeEach(async () => {
  fx = await createFixture();
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: unknown, cb?: unknown) => { if (typeof cb === 'function') (cb as () => void)(); return true; }) as typeof process.stdout.write);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(fx.dir, { recursive: true, force: true });
});

const out = (): string => stdout.mock.calls.map((call: unknown[]) => String(call[0])).join('');
const err = (): string => stderr.mock.calls.map((call: unknown[]) => String(call[0])).join('');
const events = (): Array<{ type: string; sequence: number; payload: Record<string, unknown> }> => out().split('\n').filter(Boolean).map((line: string) => JSON.parse(line));
const error = (): { error: Record<string, unknown> } => JSON.parse(err());
const candidateRefs = (): string => spawnSync('git', ['-C', fx.repo, 'for-each-ref', 'refs/heads/goal-gen/'], { encoding: 'utf8' }).stdout.trim();

function expectValidStream(): void {
  const list = events();
  expect(list.map((event) => event.sequence)).toEqual(list.map((_event, index) => index));
  for (const event of list) expect(RunEventSchema.safeParse(event).success).toBe(true);
  expect(list.some((event) => event.type.startsWith('gate.'))).toBe(false);
}

describe('provider v3 target-bound run: consumed outcomes (TBX-R29)', () => {
  it('verified on the first attempt: run.start → run.spend → run.summary with the candidate, exit 0', async () => {
    const approvalId = await mintApproval();
    expect(await run(fakeWorker([2]))).toBe(0);
    const list = events();
    expect(list.map((event) => event.type)).toEqual(['run.start', 'run.spend', 'run.summary']);
    expectValidStream();
    expect(list[0]!.payload).toEqual({
      protocolVersion: 'yellow-goal/provider-protocol/v3', executor: 'agx-claude-code', simulation: false,
      targetRepository: fx.repo, targetRepositoryHonored: true, baseSha: fx.baseSha, maxAttempts: 3, approvalId,
      manifestHash: expect.stringMatching(/^[0-9a-f]{64}$/), roMounts: [], caps: { perActionUsd: 0.5, totalUsd: 1.5 },
    });
    expect(list[1]!.payload).toEqual({ approvalId, attemptIndex: 1, costUsd: 0.1, turns: 4, durationMs: 1000, exitClass: 'success' });
    const branch = `refs/heads/goal-gen/candidate/${approvalId}`;
    expect(list[2]!.payload).toMatchObject({
      outcome: 'verified', approvalId, targetRepositoryHonored: true, baseSha: fx.baseSha, bundleDir: fx.bundleDir,
      candidateBranch: branch, outOfScopeChanges: [], outOfScopeChangesCount: 0, totalCostUsd: 0.1,
    });
    expect(list[2]!.payload.candidateCommit).toBe(git(fx.repo, ['rev-parse', branch]));
    expect(err()).toBe('');
    expect(existsSync(path.join(fx.bundleDir, 'COMPLETE'))).toBe(true);
    // The operator's checkout is untouched: HEAD stays on the base and the working tree is clean.
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.baseSha);
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('');
  });

  it('reject → repair → verified: one run.spend per attempt with its attemptIndex', async () => {
    await mintApproval();
    const worker = fakeWorker([3, 2]);
    expect(await run(worker)).toBe(0);
    const list = events();
    expect(list.map((event) => event.type)).toEqual(['run.start', 'run.spend', 'run.spend', 'run.summary']);
    expectValidStream();
    expect(list.filter((e) => e.type === 'run.spend').map((e) => e.payload.attemptIndex)).toEqual([1, 2]);
    const summary = list[3]!.payload;
    expect(summary).toMatchObject({ outcome: 'verified', totalCostUsd: 0.2 });
    expect((summary.attempts as Array<{ accepted: boolean }>).map((a) => a.accepted)).toEqual([false, true]);
    expect(worker.inputs[1]!.prompt).toContain('repair attempt 2 of 3');
  });

  it('identical failures stop early as verification-rejected (loop-detected), no candidate, exit 1', async () => {
    await mintApproval();
    expect(await run(fakeWorker([3, 3, 3]))).toBe(1);
    const list = events();
    expect(list.map((event) => event.type)).toEqual(['run.start', 'run.spend', 'run.spend', 'run.summary']);
    expectValidStream();
    const summary = list.at(-1)!.payload;
    expect(summary).toMatchObject({ outcome: 'verification-rejected', stopReason: 'loop-detected', bundleDir: fx.bundleDir });
    expect(summary).not.toHaveProperty('candidateCommit');
    expect(summary).not.toHaveProperty('candidateBranch');
    expect(error().error).toMatchObject({ code: 'RUN_VERIFICATION_REJECTED' });
    expect(candidateRefs()).toBe('');
  });

  it('a failed worker ends as worker-failed with no bundle and no candidate, exit 1', async () => {
    await mintApproval();
    expect(await run(fakeWorker(['error']))).toBe(1);
    const list = events();
    expect(list.map((event) => event.type)).toEqual(['run.start', 'run.spend', 'run.summary']);
    const summary = list[2]!.payload;
    expect(summary).toMatchObject({ outcome: 'worker-failed', reason: 'error-result', attemptIndex: 1 });
    for (const key of ['bundleDir', 'candidateCommit', 'candidateBranch']) expect(summary).not.toHaveProperty(key);
    expect(error().error).toMatchObject({ code: 'RUN_WORKER_FAILED' });
    expect(candidateRefs()).toBe('');
  });

  it('a reservation that fails after consumption still streams run.start and a worker-failed run.summary', async () => {
    const approvalId = await mintApproval();
    await writeFile(`${fx.bundleDir}.goal-gen-reserved`, 'held by another run\n', 'utf8');
    const worker = fakeWorker([2]);
    expect(await run(worker)).toBe(1);
    expect(worker.inputs).toHaveLength(0);
    expectValidStream();
    const list = events();
    expect(list.map((event) => event.type)).toEqual(['run.start', 'run.summary']);
    expect(list[0]!.payload).toMatchObject({ approvalId, baseSha: fx.baseSha, targetRepositoryHonored: true });
    expect(list[1]!.payload).toMatchObject({
      outcome: 'worker-failed', approvalId, reason: 'evidence-destination-refused', attemptIndex: 0,
      evidence: { stage: 'reserve-evidence' },
    });
    expect(error().error).toMatchObject({ code: 'RUN_WORKER_FAILED', approvalId });
    expect(candidateRefs()).toBe('');
  });
});

describe('provider v3 terminal byte budget (PP-09)', () => {
  const escaped = '😃"\\\n\u0001'.repeat(40_000);
  function summary() {
    expectValidStream();
    const lines = out().trimEnd().split('\n');
    for (const line of lines) expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(PROTOCOL_STDOUT_MAX_EVENT_BYTES);
    expect(events().filter((e) => e.type === 'run.summary')).toHaveLength(1);
    return events().at(-1)!.payload;
  }

  it('bounds rejected reasons at both levels and retains every full bundle decision', async () => {
    const approvalId = await mintApproval();
    const verify = targetBound.verifyTargetBoundPatch;
    const reasons = ['check:value:failed', escaped, 'last failure'];
    vi.spyOn(targetBound, 'verifyTargetBoundPatch').mockImplementation(async (input) => {
      const result = await verify(input);
      return { ...result, decision: { accepted: false, reasons } };
    });
    expect(await run(fakeWorker([3, 3]))).toBe(1);
    const sample = ['check:value:failed', '[truncated: 2 reasons omitted]'];
    const payload = summary();
    expect(payload).toMatchObject({
      outcome: 'verification-rejected', approvalId, baseSha: fx.baseSha, bundleDir: fx.bundleDir,
      stopReason: 'loop-detected', reasons: ['check:value:failed', '[truncated: 3 reasons omitted]'],
      attempts: [1, 2].map((attemptIndex) => ({ attemptIndex, accepted: false, reasons: sample })),
    });
    expect(payload).not.toHaveProperty('candidateCommit');
    expect(error().error).toMatchObject({ code: 'RUN_VERIFICATION_REJECTED', message: expect.stringContaining('truncated') });
    const { bundle } = targetBound.readPersistedTargetBoundBundle(fx.bundleDir);
    expect(bundle.attempts.map((a) => a.decision.reasons)).toEqual([reasons, reasons]);
    expect(bundle.decision).toEqual({ accepted: false, reasons: [...reasons, 'stopped:loop-detected'] });
  });

  it('clips a path sample below 200 entries without losing the verified commit or shortening the bundle', async () => {
    const approvalId = await mintApproval();
    const paths = ['small', ...Array.from({ length: 170 }, (_, i) => i + '中"\\'.repeat(1000))];
    const extract = targetBound.extractFilteredCandidatePatch;
    vi.spyOn(targetBound, 'extractFilteredCandidatePatch').mockImplementation((input) => {
      const result = extract(input);
      return result.ok ? { ...result, outOfScopeChanges: paths } : result;
    });
    expect(await run(fakeWorker([2]))).toBe(0);
    const payload = summary();
    const ref = `refs/heads/goal-gen/candidate/${approvalId}`;
    expect(payload).toMatchObject({
      outcome: 'verified', approvalId, candidateBranch: ref, candidateCommit: git(fx.repo, ['rev-parse', ref]),
      outOfScopeChangesCount: paths.length, outOfScopeChangesTruncated: true, attempts: [{ accepted: true }],
    });
    const sample = payload.outOfScopeChanges as string[];
    expect(sample.length).toBeGreaterThan(0);
    expect(sample.length).toBeLessThan(paths.length);
    expect(sample).toEqual(paths.slice(0, sample.length));
    const { bundle } = targetBound.readPersistedTargetBoundBundle(fx.bundleDir);
    expect(bundle.outOfScopeChanges).toEqual(paths);
    expect(bundle.attempts[0]!.outOfScopeChanges).toEqual(paths);
    expect(err()).toBe('');
  });

  it('bounds oversized worker errors without changing the failure', async () => {
    const approvalId = await mintApproval();
    expect(await run(fakeWorker([]), { workerFactory: () => { throw new Error(escaped.repeat(2)); } })).toBe(1);
    expect(summary()).toMatchObject({
      outcome: 'worker-failed', approvalId, reason: 'engine-error', evidence: { message: expect.stringContaining('truncated') },
    });
    expect(error().error.code).toBe('RUN_WORKER_FAILED');
  });

  it('preserves the protocol failure discriminator on an oversized post-start throw', async () => {
    const approvalId = await mintApproval();
    const realRun = engine.runTargetBoundRun;
    vi.spyOn(engine, 'runTargetBoundRun').mockImplementationOnce(async (input) => {
      await realRun(input);
      throw new Error(escaped.repeat(2));
    });
    expect(await run(fakeWorker(['error']))).toBe(1);
    const payload = summary();
    expect(payload).toMatchObject({
      outcome: 'worker-failed', approvalId, reason: 'engine-error',
      evidence: { stage: 'protocol', message: expect.stringContaining('truncated') },
    });
    expect(payload).not.toHaveProperty('attempts');
    expect(error().error).toMatchObject({ code: 'RUN_WORKER_FAILED', approvalId, message: expect.stringContaining('truncated') });
  });

  it('counts the actual envelope and line feed at the exact UTF-8 byte limit', async () => {
    async function fail(message: string) {
      stdout.mockClear();
      stderr.mockClear();
      await mintApproval();
      expect(await run(fakeWorker([]), { workerFactory: () => { throw new Error(message); } })).toBe(1);
      await rm(fx.approvalPath);
      expect(error().error.code).toBe('RUN_WORKER_FAILED');
      return out().split('\n').at(-2)! + '\n';
    }
    // UUIDs, hashes and timestamps vary in value but have fixed lengths.
    const prefix = '🍋"\\\n';
    const bytes = Buffer.byteLength(await fail(prefix));
    const exact = prefix + 'a'.repeat(PROTOCOL_STDOUT_MAX_EVENT_BYTES - bytes);
    const atLimit = await fail(exact);
    expect(Buffer.byteLength(atLimit)).toBe(PROTOCOL_STDOUT_MAX_EVENT_BYTES);
    expect(JSON.parse(atLimit).payload.evidence.message === exact).toBe(true);
    const over = await fail(exact + 'a');
    expect(Buffer.byteLength(over)).toBeLessThan(PROTOCOL_STDOUT_MAX_EVENT_BYTES);
    expect(JSON.parse(over).payload.evidence.message).toContain('truncated');
  });

  it('fails the transport once if even mandatory fields cannot fit', async () => {
    const approvalId = await mintApproval();
    const realRun = engine.runTargetBoundRun;
    vi.spyOn(engine, 'runTargetBoundRun').mockImplementationOnce(async (input) => {
      const result = await realRun(input);
      return { ...result, manifestHash: 'x'.repeat(PROTOCOL_STDOUT_MAX_EVENT_BYTES) };
    });
    expect(await run(fakeWorker(['error']))).toBe(1);
    expect(events().map((e) => e.type)).toEqual(['run.start', 'run.spend']);
    expect(error().error).toMatchObject({ code: 'RUN_STDOUT_TRANSPORT_FAILED', approvalId });
  });
});

describe('provider v3 target-bound run: refusals emit no events (TBX-R11)', () => {
  it('a reused approval is refused with zero stdout bytes and no worker invocation', async () => {
    const approvalId = await mintApproval();
    expect(await run(fakeWorker([2]))).toBe(0);
    stdout.mockClear();
    stderr.mockClear();
    await rm(fx.bundleDir, { recursive: true, force: true });
    await rm(fx.ledger, { force: true });
    const worker = fakeWorker([2]);
    expect(await run(worker)).toBe(1);
    expect(out()).toBe('');
    expect(error().error).toMatchObject({ code: 'APPROVAL_CONSUMED', approvalId });
    expect(worker.inputs).toEqual([]);
  });

  it.each(['AUTH_MODE_MISMATCH', 'SANDBOX_UNAVAILABLE', 'BASE_SHA_UNKNOWN', 'EVIDENCE_DESTINATION_REFUSED'])(
    'identifies the verified approval on %s without consuming it', async (code) => {
      if (code === 'BASE_SHA_UNKNOWN') fx.baseSha = 'b'.repeat(40);
      const approvalId = await mintApproval();
      const worker = fakeWorker([]);
      const sandbox = mockSandbox();
      if (code === 'SANDBOX_UNAVAILABLE') sandbox.preflight = async () => ({
        ok: false, adapter: sandbox.kind, code: 'SANDBOX_UNAVAILABLE', message: 'fixture failed',
        diagnostics: {
          platform: 'linux', bwrapPath: null, probeCommand: [], probeExitCode: null, probeSignal: null,
          probeStderr: '', apparmorRestrictUnprivilegedUserns: null, unprivilegedUsernsClone: null,
          maxUserNamespaces: null, hints: [],
        },
      });
      if (code === 'EVIDENCE_DESTINATION_REFUSED') await mkdir(fx.bundleDir);
      const env = code === 'AUTH_MODE_MISMATCH' ? { ANTHROPIC_API_KEY: 'fixture' } : {};
      expect(await run(worker, { sandbox, env })).toBe(1);
      expect(error().error).toMatchObject({ code, approvalId });
      expect(out()).toBe('');
      expect(worker.inputs).toEqual([]);
      expect(existsSync(approvalMarkerPath(approvalId, fx))).toBe(false);
      expect(existsSync(fx.ledger)).toBe(false);
    },
  );

  it('never trusts the ID from an invalid record', async () => {
    const approvalId = await mintApproval();
    await writeFile(fx.approvalPath, JSON.stringify({ approvalId }));
    const worker = fakeWorker([]);
    expect(await run(worker)).toBe(1);
    expect(error().error.code).toBe('APPROVAL_INVALID');
    expect(error().error).not.toHaveProperty('approvalId');
    expect(out()).toBe('');
    expect(worker.inputs).toEqual([]);
    expect(existsSync(approvalMarkerPath(approvalId, fx))).toBe(false);
  });

  it('a request that keeps the target read-only is refused before the approval is read', async () => {
    await mintApproval();
    await writeFile(fx.requestPath, JSON.stringify({
      ...rawRequestSample, target: { repository: fx.repo }, constraints: { readOnlyTarget: true, allowTargetEdits: false },
    }), 'utf8');
    const worker = fakeWorker([2]);
    expect(await run(worker)).toBe(1);
    expect(out()).toBe('');
    expect(error().error).toMatchObject({ code: 'MANIFEST_INVALID' });
    expect(error().error).not.toHaveProperty('approvalId');
    expect(worker.inputs).toEqual([]);
    expect(existsSync(fx.ledger)).toBe(false);
  });

  it('a missing approval is refused with zero stdout bytes', async () => {
    const worker = fakeWorker([2]);
    expect(await run(worker)).toBe(1);
    expect(out()).toBe('');
    expect(error().error).toMatchObject({ code: 'APPROVAL_MISSING' });
    expect(error().error).not.toHaveProperty('approvalId');
    expect(worker.inputs).toEqual([]);
  });

  it('an unknown base SHA is refused after the approval checks, with zero stdout bytes', async () => {
    await mintApproval();
    const invocation = parseRunInvocation([...argv()]);
    if (invocation.mode !== 'provider-v3-real') throw new Error('unreachable');
    invocation.manifestFlags['base-sha'] = 'b'.repeat(40);
    const worker = fakeWorker([2]);
    expect(await runProviderV3Real(invocation, { sandbox: mockSandbox(), workerFactory: () => worker, env: {}, stateDir: fx.stateDir })).toBe(1);
    expect(out()).toBe('');
    // The manifest differs from the approved one, so the approval refuses first (TBX-R11 order).
    expect(error().error).toMatchObject({ code: 'APPROVAL_HASH_MISMATCH' });
    expect(error().error).not.toHaveProperty('approvalId');
    expect(worker.inputs).toEqual([]);
  });
});

describe('provider v3 CLI usage (TBX-R30)', () => {
  it('--yes is a usage error before any request or approval is read', async () => {
    expect(await main(['run', ...argv(['--yes'])])).toBe(2);
    expect(out()).toBe('');
    expect(error().error).toMatchObject({ code: 'USAGE_ERROR' });
  });

  it('--executor claude-code under v3 is a usage error and never spawns', async () => {
    expect(await main(['run', fx.requestPath, '--protocol', 'v3', '--executor', 'claude-code'])).toBe(2);
    expect(out()).toBe('');
    expect(error().error).toMatchObject({ code: 'USAGE_ERROR', message: expect.stringContaining('does not support --executor claude-code') });
  });
});

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
function resolveModule(fromFile: string, specifier: string): string | undefined {
  const base = path.resolve(path.dirname(fromFile), specifier);
  return [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, path.join(base, 'index.ts')].find((c) => existsSync(c) && statSync(c).isFile());
}
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const resolved = resolveModule(file, match[1]!);
      if (resolved) queue.push(resolved);
    }
  }
  return [...seen];
}

describe('provider v3 static isolation (TBX-R30, AGX-R26 parity)', () => {
  const entry = path.join(packageRoot, 'backend/src/cli/provider-run-v3-real.ts');
  const rel = (file: string): string => path.relative(packageRoot, file).split(path.sep).join('/');
  const files = reachable(entry).map(rel);

  it('reaches the target-bound engine but never the legacy engines, the Layer-4a engine, run-command, or tests/', () => {
    expect(files).toEqual(expect.arrayContaining(['backend/src/real-run/target-bound-engine.ts', 'backend/src/sandbox/bwrap-sandbox-adapter.ts']));
    for (const file of [
      'backend/src/orchestrator/orchestrator.ts', 'backend/src/extractors/llm-extractor.ts', 'backend/src/cli/run-command.ts',
      'backend/src/runner.ts', 'backend/src/executors/claude-code-executor.ts', 'backend/src/real-run/real-run-engine.ts',
      'backend/src/cli/provider-run-v2-real.ts',
    ]) {
      expect(files, file).not.toContain(file);
    }
    expect(files.filter((file) => file.startsWith('tests/'))).toEqual([]);
  });

  it('run-command dispatches provider-v3-real only to runProviderV3Real, before any request load', () => {
    const source = readFileSync(path.join(packageRoot, 'backend/src/cli/run-command.ts'), 'utf8');
    const start = source.indexOf("if (invocation.mode === 'provider-v3-real') {");
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('\n  }\n', start));
    expect(block).toContain("import('./provider-run-v3-real')");
    expect(block.match(/\b(?:run|import)\w*\(/g)?.sort()).toEqual(['import(', 'runProviderV3Real('].sort());
    expect(start).toBeLessThan(source.indexOf('loadRunRequest(invocation.requestPath)'));
  });
});
