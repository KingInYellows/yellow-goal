/**
 * TBX-R10, R11, R12 / A3: target-bound `run manifest`, uncapped sanitized `/dev/tty` `run approve`,
 * exact TBX-R11 pre-consumption refusal order, single-use consumption, and destination reservation.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunApprovalError } from '../../backend/src/cli/errors';
import { main } from '../../backend/src/cli/index';
import {
  mintRunApprovalRecord,
  mintTargetBoundApprovalRecord,
  parseRunApprovalRecord,
  parseTargetBoundApprovalRecord,
  writeFileExclusive,
} from '../../backend/src/cli/run-approval';
import { runRunApprove, type ApprovalTerminal } from '../../backend/src/cli/run-approval-command';
import { buildRunManifest } from '../../backend/src/cli/run-manifest';
import { RepositoryGoalRequestSchema } from '../../backend/src/contracts/request';
import { releaseEvidenceReservation } from '../../backend/src/real-run/evidence-destinations';
import { createSandboxPreflightProof, type SandboxAdapter } from '../../backend/src/sandbox/types';
import {
  buildTargetBoundManifest,
  preflightTargetBoundRun,
  type TargetBoundManifestInputs,
} from '../../backend/src/target-bound';
import { requestExecutionSample as rawRequestSample } from '../contracts/support/samples';

const FIXED_NOW = new Date('2026-11-29T01:00:00.000Z');
const DURING = () => new Date('2026-11-29T01:15:00.000Z');
const FIXED_ID = '00000000-0000-4000-8000-000000000069';

function runGit(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function fakeTerminal(
  answer: string | null | ((shown: string) => string),
  tty: { stdin: boolean; output: boolean } = { stdin: true, output: true },
) {
  const stdin = Object.assign(new PassThrough(), { isTTY: tty.stdin });
  const output = Object.assign(new PassThrough(), { isTTY: tty.output });
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
    if (text.includes('Type the challenge') && !stdin.writableEnded) {
      const challenge = /^challenge:\s+(\S+)$/m.exec(text)?.[1] ?? '';
      if (answer === null) stdin.end();
      else stdin.end(`${typeof answer === 'function' ? answer(challenge) : answer}\n`);
    }
  });
  const terminal: ApprovalTerminal = { stdin, output };
  return { terminal, text: () => text };
}

function passingSandbox(): SandboxAdapter {
  return {
    kind: 'mock-sandbox',
    async preflight() {
      return {
        ok: true,
        adapter: 'mock-sandbox',
        proof: createSandboxPreflightProof({
          adapter: 'mock-sandbox',
          capabilities: { userns: true, pidns: true, netns: true },
        }),
      };
    },
    async runWorker() {
      throw new Error('not expected in preflight');
    },
    async runVerifier() {
      throw new Error('not expected in preflight');
    },
  };
}

function unavailableSandbox(): SandboxAdapter {
  return {
    kind: 'mock-unavailable',
    async preflight() {
      return {
        ok: false,
        adapter: 'mock-unavailable',
        code: 'SANDBOX_UNAVAILABLE',
        message: 'bwrap missing in test',
        diagnostics: {
          platform: 'linux',
          bwrapPath: null,
          probeCommand: ['bwrap'],
          probeExitCode: null,
          probeSignal: null,
          probeStderr: 'missing',
          apparmorRestrictUnprivilegedUserns: null,
          unprivilegedUsernsClone: null,
          maxUserNamespaces: null,
          hints: ['install bubblewrap'],
        },
      };
    },
    async runWorker() {
      throw new Error('not expected');
    },
    async runVerifier() {
      throw new Error('not expected');
    },
  };
}

let tempDir: string;
let repoDir: string;
let requestPath: string;
let stateDir: string;
let baseSha: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-approval-')));
  repoDir = path.join(tempDir, 'repo');
  stateDir = path.join(tempDir, 'state');
  await mkdir(path.join(repoDir, 'src'), { recursive: true });
  await mkdir(path.join(repoDir, 'deps'), { recursive: true });
  await writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  await writeFile(path.join(repoDir, 'deps', 'dep.txt'), 'dep\n', 'utf8');

  runGit(repoDir, ['init', '-q']);
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['-c', 'user.name=test', '-c', 'user.email=test@invalid', 'commit', '-q', '-m', 'init']);
  baseSha = runGit(repoDir, ['rev-parse', 'HEAD']);

  requestPath = path.join(tempDir, 'request.json');
  const sampleReq = RepositoryGoalRequestSchema.parse({
    ...rawRequestSample,
    target: { repository: repoDir },
  });
  await writeFile(requestPath, `${JSON.stringify(sampleReq, null, 2)}\n`, 'utf8');

  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

function cliFlags(extra: string[] = []): string[] {
  return [
    requestPath,
    '--target-bound',
    '--base-sha', baseSha,
    '--allowed-path', 'src/**',
    '--required-check', JSON.stringify({ id: 'unit', command: 'node -e "process.exit(0)"', cwd: '.' }),
    '--ro-mount', 'deps',
    '--max-attempts', '2',
    '--max-turns', '8',
    '--per-action-usd', '1',
    '--total-usd', '3',
    '--auth-mode', 'subscription',
    '--allowed-tool', 'Read',
    '--allowed-tool', 'Edit',
    '--allowed-tool', 'Bash(node *)',
    '--bundle-dir', path.join(tempDir, 'bundle'),
    '--spend-ledger', path.join(tempDir, 'spend.jsonl'),
    ...extra,
  ];
}

/** The packaged engine version: approvals are bound to it (APPROVAL_ENGINE_MISMATCH), so the
 *  fixture follows the package instead of pinning a release. */
const ENGINE_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

function makeManifestInputs(overrides: Partial<TargetBoundManifestInputs> = {}): TargetBoundManifestInputs {
  const request = RepositoryGoalRequestSchema.parse({
    ...rawRequestSample,
    target: { repository: repoDir },
  });
  return {
    engineVersion: ENGINE_VERSION,
    request,
    baseSha,
    milestonePrompt: 'Fix app.ts',
    allowedPaths: ['src/**'],
    requiredChecks: [{ id: 'unit', command: 'node -e "process.exit(0)"', cwd: '.' }],
    roMounts: ['deps'],
    maxAttempts: 2,
    allowedTools: ['Read', 'Edit', 'Bash(node *)'],
    maxTurns: 8,
    perActionUsd: 1,
    totalUsd: 3,
    authMode: 'subscription',
    bundleDir: path.join(tempDir, 'bundle'),
    spendLedgerPath: path.join(tempDir, 'spend.jsonl'),
    ...overrides,
  };
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy((err: unknown) => err instanceof RunApprovalError && err.code === code);
}

describe('target-bound manifest & approval (TBX-R10, R11, R12)', () => {
  it('renders target-bound manifest via CLI and refuses mixing --profile or missing --base-sha', async () => {
    expect(await main(['run', 'manifest', ...cliFlags(['--json'])])).toBe(0);
    const out = JSON.parse(stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('')) as {
      manifest: { schemaVersion: string; baseSha: string };
      manifestHash: string;
    };
    expect(out.manifest.schemaVersion).toBe('yellow-goal/target-bound-manifest/v1');
    expect(out.manifest.baseSha).toBe(baseSha);

    stderrSpy.mockClear();
    expect(await main(['run', 'manifest', ...cliFlags(['--profile', 'config-repair'])])).toBe(2);
    expect(JSON.parse(stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join(''))).toMatchObject({
      error: { code: 'USAGE_ERROR' },
    });

    stderrSpy.mockClear();
    const withoutBaseSha = cliFlags().filter((v, i, arr) => v !== '--base-sha' && arr[i - 1] !== '--base-sha');
    expect(await main(['run', 'manifest', ...withoutBaseSha])).toBe(1);
    expect(JSON.parse(stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join(''))).toMatchObject({
      error: { code: 'BASE_SHA_UNKNOWN' },
    });
  });

  it('displays full uncapped sanitized prompt (>1500 chars) and manifest on TTY and refuses non-TTY (TBX-R10)', async () => {
    const longPrompt = `${'A'.repeat(1600)}\n{"spoof":true}\u009b2J\u202eevil\u{e0041}\u{e0100}`;
    const approvalPath = path.join(tempDir, 'tbx-approval.json');
    const { terminal, text } = fakeTerminal((shown) => shown);

    const res = await runRunApprove([...cliFlags(['--prompt', longPrompt]), '--out', approvalPath, '--json'], {
      terminal,
      clock: () => FIXED_NOW,
      newId: () => FIXED_ID,
    });
    expect(res.output.approvalId).toBe(FIXED_ID);

    const shown = text();
    const promptLine = shown.split('\n').find((line) => line.startsWith('prompt:'))!;
    expect(promptLine.length).toBeGreaterThan(1600);
    expect(promptLine).not.toContain('…');
    expect(promptLine).toContain('\\n');
    expect(shown).not.toMatch(/[\u009b\u202e\u{e0041}\u{e0100}]/u);
    expect(shown).toContain(`baseSha:          ${baseSha}`);
    expect(shown).toContain('roMounts:');

    const record = parseTargetBoundApprovalRecord(await readFile(approvalPath, 'utf8'));
    expect(record.manifest.milestonePrompt).toBe(longPrompt);
    expect(() => parseRunApprovalRecord(JSON.stringify(record))).toThrow();

    const l4a = mintRunApprovalRecord(
      buildRunManifest({
        engineVersion: '0.4.0',
        request: RepositoryGoalRequestSchema.parse(rawRequestSample),
        profileId: 'config-repair',
        allowedTools: ['Read'],
        maxTurns: 4,
        perActionUsd: 1,
        totalUsd: 2,
        authMode: 'subscription',
        bundleDir: path.join(tempDir, 'l4a-bundle'),
        spendLedgerPath: path.join(tempDir, 'l4a-spend.jsonl'),
      }),
    );
    expect(() => parseTargetBoundApprovalRecord(JSON.stringify(l4a))).toThrow();

    await expectErrorCode(
      runRunApprove([...cliFlags(), '--out', path.join(tempDir, 'nontty.json')], {
        terminal: fakeTerminal((s) => s, { stdin: false, output: true }).terminal,
      }),
      'APPROVAL_TTY_REQUIRED',
    );
  });

  it('enforces exact TBX-R11 pre-consumption refusal order without consuming on any refusal', async () => {
    const approvalPath = path.join(tempDir, 'approval.json');
    const { terminal } = fakeTerminal((shown) => shown);
    await runRunApprove([...cliFlags(['--prompt', 'Fix app.ts']), '--out', approvalPath], {
      terminal,
      clock: () => FIXED_NOW,
      newId: () => FIXED_ID,
    });
    const markerPath = path.join(stateDir, 'consumed', FIXED_ID);

    // Fail everything simultaneously: missing approval beats auth, sandbox, baseSha, roMount, evidence, cancel
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs({ authMode: 'api-key', roMounts: ['missing'] }),
        approvalPath: path.join(tempDir, 'missing.json'),
        sandbox: unavailableSandbox(),
        env: {},
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'APPROVAL_MISSING',
    );

    // Pre-create bundleDir so EVIDENCE_DESTINATION_REFUSED is genuinely armed during precedence checks
    await mkdir(path.join(tempDir, 'bundle'), { recursive: true });

    // Mint an approval whose manifest binds an unknown 40-char baseSha to test BASE_SHA_UNKNOWN precedence
    const unknownBaseSha = 'f'.repeat(40);
    const badShaApprovalPath = path.join(tempDir, 'bad-sha-approval.json');
    const badShaRecord = mintTargetBoundApprovalRecord(
      buildTargetBoundManifest(makeManifestInputs({ baseSha: unknownBaseSha })),
      { clock: () => FIXED_NOW, newId: () => '00000000-0000-4000-8000-000000000070' },
    );
    await writeFileExclusive(badShaApprovalPath, `${JSON.stringify(badShaRecord, null, 2)}\n`);

    // Wrong authMode + unavailable sandbox + unknown baseSha + missing roMount + existing bundleDir + aborted -> AUTH_MODE_MISMATCH wins
    await rm(path.join(repoDir, 'deps'), { recursive: true, force: true });
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs({ baseSha: unknownBaseSha }),
        approvalPath: badShaApprovalPath,
        sandbox: unavailableSandbox(),
        env: { ANTHROPIC_API_KEY: 'sk-test-override' },
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'AUTH_MODE_MISMATCH',
    );

    // Matching authMode + unavailable sandbox + unknown baseSha + missing roMount + existing bundleDir + aborted -> SANDBOX_UNAVAILABLE wins
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs({ baseSha: unknownBaseSha }),
        approvalPath: badShaApprovalPath,
        sandbox: unavailableSandbox(),
        env: {},
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'SANDBOX_UNAVAILABLE',
    );

    // Passing sandbox + unknown baseSha + missing roMount + existing bundleDir + aborted -> BASE_SHA_UNKNOWN beats RO_MOUNT_INVALID, EVIDENCE_DESTINATION_REFUSED & RUN_CANCELLED
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs({ baseSha: unknownBaseSha }),
        approvalPath: badShaApprovalPath,
        sandbox: passingSandbox(),
        env: {},
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'BASE_SHA_UNKNOWN',
    );

    // Valid baseSha + missing roMount on disk + existing bundleDir + abort -> RO_MOUNT_INVALID beats EVIDENCE_DESTINATION_REFUSED & RUN_CANCELLED
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs(),
        approvalPath,
        sandbox: passingSandbox(),
        env: {},
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'RO_MOUNT_INVALID',
    );

    // Restore deps, keep bundleDir existing + abort -> EVIDENCE_DESTINATION_REFUSED beats RUN_CANCELLED
    await mkdir(path.join(repoDir, 'deps'), { recursive: true });
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs(),
        approvalPath,
        sandbox: passingSandbox(),
        env: {},
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'EVIDENCE_DESTINATION_REFUSED',
    );

    // Remove bundleDir, keep AbortSignal aborted -> RUN_CANCELLED, and approval is STILL unconsumed
    await rm(path.join(tempDir, 'bundle'), { recursive: true, force: true });
    await expectErrorCode(
      preflightTargetBoundRun({
        manifestInputs: makeManifestInputs(),
        approvalPath,
        sandbox: passingSandbox(),
        env: {},
        signal: AbortSignal.abort(),
        clock: DURING,
        stateDir,
      }),
      'RUN_CANCELLED',
    );
    await expect(stat(markerPath)).rejects.toThrow();

    // Passing preflight consumes approval once and reserves destinations
    const preflight = await preflightTargetBoundRun({
      manifestInputs: makeManifestInputs(),
      approvalPath,
      sandbox: passingSandbox(),
      env: {},
      clock: DURING,
      stateDir,
    });
    try {
      expect((await stat(markerPath)).isFile()).toBe(true);
      expect((await stat(path.join(tempDir, 'bundle.goal-gen-reserved'))).isFile()).toBe(true);

      // Copied approval file cannot replay
      const copied = path.join(tempDir, 'copied-approval.json');
      await copyFile(approvalPath, copied);
      await expectErrorCode(
        preflightTargetBoundRun({
          manifestInputs: makeManifestInputs(),
          approvalPath: copied,
          sandbox: passingSandbox(),
          env: {},
          clock: DURING,
          stateDir,
        }),
        'APPROVAL_CONSUMED',
      );
    } finally {
      releaseEvidenceReservation(preflight.reservation);
    }
  });
});
