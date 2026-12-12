/**
 * TBX-R4, R5, R13, R24: the production target-bound worker maps one attempt onto
 * `SandboxAdapter.runWorker` (sandboxed `Bash`, `seed-credentials` home or the API key, prompt on
 * stdin) and classifies the result envelope. A recording mock sandbox stands in for `bwrap`, so
 * nothing here spawns `claude`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTargetBoundWorkerArgs,
  createSandboxedClaudeWorker,
  TARGET_BOUND_DENY_RULES,
} from '../../backend/src/real-run/target-bound-worker';
import {
  createSandboxPreflightProof,
  type SandboxAdapter,
  type SandboxExecRequest,
  type SandboxResult,
  type WorkerSandboxProfile,
} from '../../backend/src/sandbox/types';
import type { TargetBoundManifest } from '../../backend/src/target-bound';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function manifest(overrides: Partial<TargetBoundManifest> = {}): TargetBoundManifest {
  return {
    schemaVersion: 'yellow-goal/target-bound-manifest/v1',
    engineVersion: '0.4.0',
    protocolId: 'yellow-goal/provider-protocol/v3',
    targetRepository: '/srv/target',
    baseSha: 'a'.repeat(40),
    requestHash: 'b'.repeat(64),
    milestonePrompt: 'Fix it.',
    promptDigest: 'c'.repeat(64),
    allowedPaths: ['src/**'],
    requiredChecks: [{ id: 'test', command: 'node --test', cwd: '.' }],
    requiredChecksDigest: 'd'.repeat(64),
    roMounts: ['node_modules'],
    maxAttempts: 2,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Bash(node *)', 'Edit(./src/**)', 'Read(./**)'],
    disallowedTools: ['Bash(curl *)'],
    maxTurns: 12,
    caps: { perActionUsd: 0.5, totalUsd: 1 },
    actionTimeoutMs: 120_000,
    runWallClockMs: 600_000,
    authMode: 'subscription',
    expiresInMinutes: 30,
    evidence: { bundleDir: '/srv/evidence/bundle', spendLedgerPath: '/srv/evidence/spend.jsonl' },
    ...overrides,
  } as TargetBoundManifest;
}

function recordingSandbox(result: Partial<SandboxResult>): SandboxAdapter & { calls: Array<{ profile: WorkerSandboxProfile; request: SandboxExecRequest }> } {
  const calls: Array<{ profile: WorkerSandboxProfile; request: SandboxExecRequest }> = [];
  return {
    kind: 'recording',
    calls,
    async preflight() {
      return { ok: true, adapter: 'recording', proof: createSandboxPreflightProof({ adapter: 'recording', capabilities: { userns: true, pidns: true, netns: true } }) };
    },
    async runWorker(profile, request) {
      calls.push({ profile, request });
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none', ...result };
    },
    async runVerifier() {
      throw new Error('not used');
    },
  };
}

function envelope(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 5, duration_ms: 7000, total_cost_usd: 0.03, ...fields });
}

function homeWithCredentials(): string {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'goal-gen-tbx-home-')));
  dirs.push(home);
  mkdirSync(path.join(home, '.claude'));
  writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
  return home;
}

const attempt = { attemptIndex: 1, checkoutPath: '/tmp/checkout', prompt: 'do the thing', maxBudgetUsd: 0.25, signal: new AbortController().signal };

describe('target-bound worker argv (TBX-R5)', () => {
  it('enables sandboxed Bash, keeps the control-path and network denies, and pins config', () => {
    const argv = buildTargetBoundWorkerArgs(manifest(), 0.25);
    expect(argv.slice(0, 11)).toEqual(['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--model', 'sonnet', '--max-turns', '12', '--tools', 'Bash,Edit,Read']);
    expect(argv).toContain('Bash(node *)');
    expect(TARGET_BOUND_DENY_RULES).not.toContain('Bash');
    expect(TARGET_BOUND_DENY_RULES).toEqual(expect.arrayContaining(['Edit(./.git/**)', 'Write(./**/.claude/**)', 'WebFetch', 'WebSearch']));
    const denied = argv.flatMap((arg, i) => (argv[i - 1] === '--disallowedTools' ? [arg] : []));
    expect(denied).toEqual(['Bash(curl *)', ...TARGET_BOUND_DENY_RULES]);
    expect(argv.slice(argv.indexOf('--max-budget-usd'), argv.indexOf('--max-budget-usd') + 2)).toEqual(['--max-budget-usd', '0.25']);
    expect(argv.slice(-3)).toEqual(['--setting-sources', 'project', '--strict-mcp-config']);
    expect(argv.join(' ')).not.toContain('do the thing');
  });
});

describe('createSandboxedClaudeWorker', () => {
  it('subscription: stages only .claude/.credentials.json into an empty sandbox home and sends the prompt on stdin', async () => {
    const home = homeWithCredentials();
    const sandbox = recordingSandbox({ stdout: envelope({}) });
    const run = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: home } }).run(attempt);
    expect(run).toMatchObject({ status: 'succeeded', costUsd: 0.03, turns: 5, durationMs: 7000, exitCode: 0 });
    const { profile, request } = sandbox.calls[0]!;
    expect(profile).toEqual({
      checkoutPath: '/tmp/checkout',
      roMounts: [{ source: '/srv/target/node_modules', target: 'node_modules' }],
      authMode: 'subscription',
      sandboxHome: '/home/sandbox',
      homeSeedFiles: [{ source: path.join(home, '.claude', '.credentials.json'), relativeTarget: '.claude/.credentials.json', mode: 0o600 }],
    });
    expect(request).toMatchObject({ command: 'claude', cwd: '/tmp/checkout', stdin: 'do the thing', timeoutMs: 120_000 });
  });

  it('api-key: passes only ANTHROPIC_API_KEY and seeds no home files', async () => {
    const sandbox = recordingSandbox({ stdout: envelope({}) });
    await createSandboxedClaudeWorker(manifest({ authMode: 'api-key' }), sandbox, { env: { ANTHROPIC_API_KEY: 'sk-test' } }).run(attempt);
    const { profile } = sandbox.calls[0]!;
    expect(profile.env).toEqual({ ANTHROPIC_API_KEY: 'sk-test' });
    expect(profile.homeSeedFiles).toBeUndefined();
  });

  it('refuses without spawning when credentials are missing or the auth mode does not match', async () => {
    const sandbox = recordingSandbox({ stdout: envelope({}) });
    const missing = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: '/nonexistent' } }).run(attempt);
    expect(missing).toMatchObject({ status: 'failed', failureClass: 'auth-mode-mismatch' });
    const mismatch = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: homeWithCredentials(), ANTHROPIC_API_KEY: 'sk' } }).run(attempt);
    expect(mismatch).toMatchObject({ status: 'failed', failureClass: 'auth-mode-mismatch' });
    expect(sandbox.calls).toHaveLength(0);
  });

  it('marks runtime sandbox preflight failure as unspawned without introducing a new failure class', async () => {
    const sandbox = recordingSandbox({ killReason: 'sandbox-unavailable', exitCode: null, stderr: 'user namespaces unavailable' });
    const run = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: homeWithCredentials() } }).run(attempt);
    expect(run).toMatchObject({ status: 'failed', failureClass: 'spawn-error', spawned: false });
    expect(run.stderr).toContain('sandbox-unavailable');
    expect(run.costUsd).toBeUndefined();
  });

  it.each<[string, Partial<SandboxResult>]>([
    ['a generic spawn error', { killReason: 'spawn-error' }],
    ['a sandbox error', { killReason: 'sandbox-error' }],
    ['an exit code', { exitCode: 1 }],
    ['a signal', { signal: 'SIGKILL' }],
    ['output', { stdout: 'partial' }],
    ['discarded output', { stdoutTruncated: true }],
    ['discarded diagnostics', { stderrTruncated: true }],
    ['a spawn error message', { spawnErrorMessage: 'launch failed' }],
    ['a sandbox error message', { sandboxErrorMessage: 'missing exit status' }],
    ['a surviving group', { processGroupSurvived: true }],
  ])('keeps the attempt metered when the sandbox reports %s', async (_name, fields) => {
    const sandbox = recordingSandbox({ killReason: 'sandbox-unavailable', exitCode: null, ...fields });
    const run = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: homeWithCredentials() } }).run(attempt);
    expect(run.status).toBe('failed');
    expect(run.spawned).toBeUndefined();
    expect(run.costUsd).toBeUndefined();
  });

  it.each([
    ['permission denial on a success envelope', { stdout: envelope({ permission_denials: [{ tool_name: 'Bash' }] }) }, 'permission-denied'],
    ['missing cost', { stdout: envelope({ total_cost_usd: undefined }) }, 'cost-unmetered'],
    ['max turns', { stdout: envelope({ subtype: 'error_max_turns', is_error: true }), exitCode: 1 }, 'max-turns'],
    ['budget stop', { stdout: envelope({ subtype: 'error_max_budget_usd', is_error: true }), exitCode: 1 }, 'budget'],
    ['unparseable stdout', { stdout: 'not json' }, 'malformed-output'],
    ['timeout', { killReason: 'timeout' as const, exitCode: null }, 'timeout'],
    ['sandbox error', { killReason: 'sandbox-error' as const, sandboxErrorMessage: 'bind failed', exitCode: null }, 'spawn-error'],
    ['surviving process group', { processGroupSurvived: true, stdout: envelope({}) }, 'worker-not-terminated'],
  ])('classifies %s as %s', async (_name, result, failureClass) => {
    const sandbox = recordingSandbox(result);
    const run = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: homeWithCredentials() } }).run(attempt);
    expect(run.status).toBe('failed');
    expect(run.failureClass).toBe(failureClass);
  });

  it('reports uncertain teardown without claiming a surviving process was observed', async () => {
    const sandbox = recordingSandbox({ killReason: 'sandbox-error', processGroupSurvived: true, exitCode: 0 });
    const run = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: homeWithCredentials() } }).run(attempt);
    expect(run).toMatchObject({ status: 'failed', failureClass: 'worker-not-terminated' });
    expect(run.stderr).toContain('could not confirm sandbox teardown');
    expect(run.spawned).toBeUndefined();
    expect(run.costUsd).toBeUndefined();
  });

  it('reports a cancel as cancelled', async () => {
    const sandbox = recordingSandbox({ killReason: 'cancel', exitCode: null });
    const run = await createSandboxedClaudeWorker(manifest(), sandbox, { env: { HOME: homeWithCredentials() } }).run(attempt);
    expect(run).toMatchObject({ status: 'cancelled', failureClass: 'cancel' });
  });
});
