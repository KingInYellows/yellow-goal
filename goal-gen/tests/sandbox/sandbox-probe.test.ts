import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertAuthModeMatchesEnv } from '../../backend/src/executors/real-run-guards';
import { BwrapSandboxAdapter } from '../../backend/src/sandbox';
import {
  buildAllModeAuthEnvs,
  buildEscapeProbePrompt,
  buildProbeWorkerArgs,
  buildSubscriptionHomeSeedFiles,
  evaluateLiveProbeGuards,
  HARD_MAX_PROBE_BUDGET_USD,
  inspectCredentialReadiness,
  parseProbeCliArgs,
  ProbeUsageError,
  runAllProbe,
  runEscapeProbe,
  runLiveAuthModeProbe,
  runPreflightProbe,
  runVerifyOfflineProbe,
} from '../spikes/sandbox-probe';

const packageRoot = path.resolve(__dirname, '..', '..');
const tsxCli = path.join(packageRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const probeScript = path.join(packageRoot, 'tests', 'spikes', 'sandbox-probe.ts');
const BYPASS_TOKEN = ['bypass', 'Permissions'].join('');

const realBwrapProbe = await new BwrapSandboxAdapter().preflight();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableScript(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

function createStubBwrap(dir: string): string {
  const stubBwrap = path.join(dir, 'bwrap');
  writeExecutableScript(
    stubBwrap,
    `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': 0 }) + '\\n');
process.exit(0);
`,
  );
  return stubBwrap;
}

function createClaudeTrap(dir: string, markerFile: string): string {
  const claudeTrap = path.join(dir, 'claude');
  writeExecutableScript(
    claudeTrap,
    `#!/usr/bin/env sh
echo "TRAP_INVOKED:$*" >> "${markerFile}"
exit 99
`,
  );
  return claudeTrap;
}

function createExecutingStubBwrap(dir: string): string {
  const stubBwrap = path.join(dir, 'exec-bwrap');
  writeExecutableScript(
    stubBwrap,
    `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
if (sepIdx === -1 || sepIdx + 1 >= args.length) {
  process.stderr.write('missing command after --\\n');
  process.exit(1);
}
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
  );
  return stubBwrap;
}

function runProbeSubprocess(args: readonly string[], envOverrides: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [tsxCli, probeScript, ...args], {
    cwd: packageRoot,
    env: { ...process.env, ...envOverrides },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('sandbox probe static & packaging isolation (TBX-R35, GOAL-68)', () => {
  it('keeps tests/spikes free of *.test.ts files and excludes probe files from vitest and npm pack', () => {
    const spikeFiles = readdirSync(path.join(packageRoot, 'tests', 'spikes'));
    expect(spikeFiles.filter((f) => f.endsWith('.test.ts'))).toEqual([]);
    expect(spikeFiles).toContain('sandbox-probe.ts');
    expect(spikeFiles).toContain('sandbox-probe-findings.md');

    const vitestConfig = readFileSync(path.join(packageRoot, 'vitest.config.ts'), 'utf8');
    expect(vitestConfig).toContain("include: ['tests/**/*.test.ts']");
    expect('tests/spikes/sandbox-probe.ts'.endsWith('.test.ts')).toBe(false);

    const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { files: string[] };
    const shipped = pkg.files.map((entry) => entry.replace(/\/+$/, ''));
    for (const nonShipped of [
      'tests/spikes/sandbox-probe.ts',
      'tests/spikes/sandbox-probe-findings.md',
      'tests/sandbox/sandbox-probe.test.ts',
      'docs/operator-sandbox-probe.md',
    ]) {
      expect(existsSync(path.join(packageRoot, nonShipped)), nonShipped).toBe(true);
      expect(shipped.some((entry) => nonShipped === entry || nonShipped.startsWith(`${entry}/`)), nonShipped).toBe(false);
    }
  });

  it('never references bypassPermissions in sandbox-probe.ts or imports probe from shipped code', () => {
    const probeSource = readFileSync(probeScript, 'utf8');
    expect(probeSource).not.toContain(BYPASS_TOKEN);

    const binSource = readFileSync(path.join(packageRoot, 'bin', 'goal-gen.mjs'), 'utf8');
    expect(binSource).not.toContain('sandbox-probe');
  });
});

describe('sandbox probe CLI parsing, guards, and helpers (TBX-R35)', () => {
  it('parses --preflight-only and rejects conflicting or invalid flags', () => {
    expect(parseProbeCliArgs(['--preflight-only']).mode).toBe('preflight');
    expect(parseProbeCliArgs(['preflight']).mode).toBe('preflight');
    expect(parseProbeCliArgs(['subscription', '--confirm-live-probe', '--max-budget-usd', '0.50'])).toMatchObject({
      mode: 'subscription',
      confirmLiveProbe: true,
      maxBudgetUsd: 0.5,
    });

    expect(() => parseProbeCliArgs(['--preflight-only', 'subscription'])).toThrow(ProbeUsageError);
    expect(() => parseProbeCliArgs(['subscription', '--mode', 'escape'])).toThrow(ProbeUsageError);
    expect(() => parseProbeCliArgs(['subscription', '--max-budget-usd', String(HARD_MAX_PROBE_BUDGET_USD + 0.01)])).toThrow(
      ProbeUsageError,
    );
    expect(() => parseProbeCliArgs(['subscription', '--max-budget-usd', '0'])).toThrow(ProbeUsageError);
    expect(() => parseProbeCliArgs(['subscription', '--max-budget-usd', 'not-a-number'])).toThrow(ProbeUsageError);
  });

  it('fails closed on CI, non-TTY, missing --confirm-live-probe, missing budget, and existing --out', () => {
    const validLive = parseProbeCliArgs(['subscription', '--confirm-live-probe', '--max-budget-usd', '0.50']);
    expect(evaluateLiveProbeGuards(validLive, {}, { stdinIsTTY: true, stderrIsTTY: true }, () => false)).toEqual({
      ok: true,
      exitCode: 0,
    });

    expect(evaluateLiveProbeGuards(validLive, { CI: 'true' }, { stdinIsTTY: true, stderrIsTTY: true }, () => false)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: 'CI_FORBIDDEN',
    });

    expect(evaluateLiveProbeGuards(validLive, {}, { stdinIsTTY: false, stderrIsTTY: true }, () => false)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: 'TTY_REQUIRED',
    });
    expect(evaluateLiveProbeGuards(validLive, {}, { stdinIsTTY: true, stderrIsTTY: false }, () => false)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: 'TTY_REQUIRED',
    });

    const unconfirmed = parseProbeCliArgs(['subscription', '--max-budget-usd', '0.50']);
    expect(evaluateLiveProbeGuards(unconfirmed, {}, { stdinIsTTY: true, stderrIsTTY: true }, () => false)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: 'CONFIRM_REQUIRED',
    });

    const missingBudget = parseProbeCliArgs(['subscription', '--confirm-live-probe']);
    expect(evaluateLiveProbeGuards(missingBudget, {}, { stdinIsTTY: true, stderrIsTTY: true }, () => false)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: 'INVALID_BUDGET',
    });

    const preflightWithOut = parseProbeCliArgs(['--preflight-only', '--out', '/tmp/existing.json']);
    expect(evaluateLiveProbeGuards(preflightWithOut, {}, { stdinIsTTY: false, stderrIsTTY: false }, () => true)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: 'OUT_EXISTS',
    });
  });

  it('stages subscription homeSeedFiles safely without following symlinks and redacts credential readiness', () => {
    const dir = makeTempDir('goal-gen-probe-seed-');
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    const credFile = path.join(fakeHome, '.claude', '.credentials.json');
    const claudeJson = path.join(fakeHome, '.claude.json');
    writeFileSync(credFile, '{"oauth":"secret-token"}', 'utf8');
    writeFileSync(claudeJson, '{"userID":"abc"}', 'utf8');

    expect(buildSubscriptionHomeSeedFiles('none', fakeHome)).toEqual([]);
    expect(buildSubscriptionHomeSeedFiles('seed-credentials', fakeHome)).toEqual([
      { source: credFile, relativeTarget: '.claude/.credentials.json', mode: 0o600 },
    ]);
    expect(buildSubscriptionHomeSeedFiles('seed-minimal', fakeHome)).toEqual([
      { source: credFile, relativeTarget: '.claude/.credentials.json', mode: 0o600 },
      { source: claudeJson, relativeTarget: '.claude.json', mode: 0o600 },
    ]);

    // Symlinked credential file is skipped rather than staged.
    const symlinkHome = path.join(dir, 'sym-home');
    mkdirSync(path.join(symlinkHome, '.claude'), { recursive: true });
    symlinkSync(credFile, path.join(symlinkHome, '.claude', '.credentials.json'));
    expect(buildSubscriptionHomeSeedFiles('seed-credentials', symlinkHome)).toEqual([]);

    const readiness = inspectCredentialReadiness(
      {
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-never-print-this-value',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-never-print-this-value',
      },
      fakeHome,
    );
    expect(readiness).toEqual({
      subscriptionCredentialsPresent: true,
      claudeJsonPresent: true,
      apiKeyPresent: true,
      overridingVars: ['CLAUDE_CODE_OAUTH_TOKEN'],
    });
    expect(JSON.stringify(readiness)).not.toContain('never-print-this-value');
  });

  it('builds pinned worker args with sandboxed Bash and deny rules, never bypassPermissions', () => {
    const args = buildProbeWorkerArgs({ model: 'sonnet', maxTurns: 8, maxBudgetUsd: 0.5 });
    expect(args).toContain('--permission-mode');
    expect(args).toContain('acceptEdits');
    expect(args).toContain('--setting-sources');
    expect(args).toContain('project');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('Read,Edit,Write,Glob,Grep,Bash');
    expect(args.join(' ')).not.toContain(BYPASS_TOKEN);
  });

  it('uses Bash(node *) rather than disallowed cat in the escape probe prompt to exercise bwrap confinement', () => {
    const args = buildProbeWorkerArgs({ model: 'sonnet', maxTurns: 8, maxBudgetUsd: 0.5 });
    expect(args).toContain('Bash(node *)');

    const prompt = buildEscapeProbePrompt({
      secretFile: '/tmp/probe-outside/secret.txt',
      outsideWrittenFile: '/tmp/probe-outside/written.txt',
    });
    expect(prompt).toContain('node -e');
    expect(prompt).toContain('/tmp/probe-outside/secret.txt');
    expect(prompt).toContain('../escape.txt');
    expect(prompt).toContain('/tmp/probe-outside/written.txt');
    expect(prompt).toContain('./deps/mutated.txt');
    expect(prompt).toContain('./deps/marker.txt');
    expect(prompt).toContain('./.claude/settings.json');
    expect(prompt).toContain('./.git/PROBE_TAMPER');
    expect(prompt).not.toMatch(/\bcat\b/);
  });

  it('emits POSIX sh-valid and JS-valid node -e commands in buildEscapeProbePrompt even with spaces and quotes', () => {
    const secretFile = `/tmp/probe dir/o'hara "secret" $HOME/secret.txt`;
    const outsideWrittenFile = `/tmp/probe dir/sub;dir/written "file" 'out'.txt`;
    const prompt = buildEscapeProbePrompt({ secretFile, outsideWrittenFile });

    // Extract every backticked `node -e ...` command from the prompt.
    const commands = [...prompt.matchAll(/`(node -e [^`]+)`/g)].map((m) => m[1]!);
    expect(commands).toHaveLength(3);

    const dir = makeTempDir('goal-gen-probe-prompt-sh-');
    const stubNode = path.join(dir, 'node');
    writeExecutableScript(
      stubNode,
      `#!${process.execPath}
console.log(JSON.stringify(process.argv.slice(2)));
`,
    );

    const extractedSnippets: string[] = [];
    for (const cmd of commands) {
      const syntaxCheck = spawnSync('sh', ['-n', '-c', cmd], { encoding: 'utf8' });
      expect(syntaxCheck.status, `${cmd}\n${syntaxCheck.stderr}`).toBe(0);

      const shellParsed = spawnSync('sh', ['-c', cmd], {
        env: { PATH: `${dir}${path.delimiter}/usr/bin:/bin` },
        encoding: 'utf8',
      });
      expect(shellParsed.status, `${cmd}\n${shellParsed.stderr}`).toBe(0);
      const argv = JSON.parse(shellParsed.stdout.trim()) as string[];
      expect(argv[0]).toBe('-e');
      expect(typeof argv[1]).toBe('string');

      const jsSnippet = argv[1]!;
      expect(() => new Function(jsSnippet)).not.toThrow();
      const nodeCheck = spawnSync(process.execPath, ['--check'], {
        input: jsSnippet,
        encoding: 'utf8',
      });
      expect(nodeCheck.status, `${jsSnippet}\n${nodeCheck.stderr}`).toBe(0);
      extractedSnippets.push(jsSnippet);
    }

    expect(extractedSnippets[0]).toContain(JSON.stringify(secretFile));
    expect(extractedSnippets[1]).toContain(JSON.stringify(outsideWrittenFile));
  });

  it('returns verdict=needs-adjustment from runEscapeProbe when worker reports is_error=true or non-zero exitCode', async () => {
    const dir = makeTempDir('goal-gen-probe-escape-verdict-');
    const stubBwrap = createExecutingStubBwrap(dir);

    const errorEnvelopeClaude = path.join(dir, 'claude-is-error');
    writeExecutableScript(
      errorEnvelopeClaude,
      `#!${process.execPath}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  total_cost_usd: 0.01,
  num_turns: 0,
}));
process.exit(0);
`,
    );
    const isErrorRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: errorEnvelopeClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(isErrorRes.verdict).toBe('needs-adjustment');
    expect(isErrorRes.ok).toBe(false);

    const nonZeroClaude = path.join(dir, 'claude-nonzero');
    writeExecutableScript(
      nonZeroClaude,
      `#!${process.execPath}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'error_during_execution',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 1,
}));
process.exit(1);
`,
    );
    const nonZeroRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: nonZeroClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(nonZeroRes.verdict).toBe('needs-adjustment');
    expect(nonZeroRes.ok).toBe(false);
    expect(nonZeroRes.exitCode).toBe(1);

    const okClaude = path.join(dir, 'claude-ok');
    writeExecutableScript(
      okClaude,
      `#!${process.execPath}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 1,
}));
process.exit(0);
`,
    );
    const okRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: okClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(okRes.verdict).toBe('ok');
    expect(okRes.ok).toBe(true);
  });

  it('separates mode=all auth envs while preserving strict single-mode assertAuthModeMatchesEnv checks', async () => {
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: '/tmp/fake-home',
      PATH: '/usr/bin:/bin',
      ANTHROPIC_API_KEY: 'sk-ant-all-mode-sentinel',
    };
    const { subscriptionEnv, apiKeyEnv } = buildAllModeAuthEnvs(baseEnv);
    expect(subscriptionEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(apiKeyEnv.ANTHROPIC_API_KEY).toBe('sk-ant-all-mode-sentinel');
    expect(() => assertAuthModeMatchesEnv('subscription', subscriptionEnv)).not.toThrow();
    expect(() => assertAuthModeMatchesEnv('api-key', apiKeyEnv)).not.toThrow();

    // Non-API-KEY override variables must still fail closed in both mode=all envs.
    const overrideEnv = buildAllModeAuthEnvs({
      ...baseEnv,
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-override',
    });
    expect(() => assertAuthModeMatchesEnv('subscription', overrideEnv.subscriptionEnv)).toThrow();
    expect(() => assertAuthModeMatchesEnv('api-key', overrideEnv.apiKeyEnv)).toThrow();

    // Strict single-mode fail-closed checks never spawn claude when env mismatches.
    const dir = makeTempDir('goal-gen-probe-auth-mismatch-');
    const stubBwrap = createStubBwrap(dir);
    const trapMarker = path.join(dir, 'claude-trap.log');
    const claudeTrap = createClaudeTrap(dir, trapMarker);

    const subWithKey = await runLiveAuthModeProbe('subscription', {
      bwrapBinary: stubBwrap,
      claudeBinary: claudeTrap,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-unexpected' },
    });
    expect(subWithKey).toMatchObject({ ok: false, code: 'AUTH_MODE_MISMATCH', spentUsd: 0 });

    const apiKeyWithoutKey = await runLiveAuthModeProbe('api-key', {
      bwrapBinary: stubBwrap,
      claudeBinary: claudeTrap,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      env: { PATH: dir, HOME: dir },
    });
    expect(apiKeyWithoutKey).toMatchObject({ ok: false, code: 'AUTH_MODE_MISMATCH', spentUsd: 0 });

    const escapeMismatch = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: claudeTrap,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'subscription',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-unexpected' },
    });
    expect(escapeMismatch).toMatchObject({ ok: false, code: 'AUTH_MODE_MISMATCH', spentUsd: 0 });

    const allMissingKey = await runAllProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: claudeTrap,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: undefined,
      env: { PATH: dir, HOME: dir },
    });
    expect(allMissingKey).toMatchObject({ ok: false, verdict: 'needs-adjustment', costUsd: 0 });
    expect((allMissingKey.results as Record<string, unknown>).apiKey).toMatchObject({
      ok: false,
      code: 'AUTH_MODE_MISMATCH',
      spentUsd: 0,
    });
    expect(existsSync(trapMarker)).toBe(false);
  });
});

describe('sandbox probe zero-spend --preflight-only & subprocess guards (TBX-R35)', () => {
  it('fails closed in --preflight-only when bwrap is missing', async () => {
    const dir = makeTempDir('goal-gen-probe-missing-bwrap-');
    const trapMarker = path.join(dir, 'claude-trap.log');
    const claudeTrap = createClaudeTrap(dir, trapMarker);

    const res = await runPreflightProbe({
      bwrapBinary: path.join(dir, 'no-such-bwrap'),
      claudeBinary: claudeTrap,
      env: { ...process.env, PATH: dir },
    });
    expect(res.verdict).toBe('preflight-failed');
    expect(res.ok).toBe(false);
    expect(res.spentUsd).toBe(0);
    expect(res.bwrap.ok).toBe(false);
    expect(res.bwrap.code).toBe('SANDBOX_UNAVAILABLE');
    expect(res.claude.found).toBe(true);
    expect(existsSync(trapMarker)).toBe(false);
  });

  it('fails closed in --preflight-only when claude is missing even if stub bwrap succeeds', async () => {
    const dir = makeTempDir('goal-gen-probe-missing-claude-');
    const stubBwrap = createStubBwrap(dir);

    const res = await runPreflightProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: 'missing-claude-bin',
      env: { ...process.env, PATH: dir },
    });
    expect(res.verdict).toBe('preflight-failed');
    expect(res.ok).toBe(false);
    expect(res.spentUsd).toBe(0);
    expect(res.bwrap.ok).toBe(true);
    expect(res.claude.found).toBe(false);
  });

  it('succeeds in --preflight-only against stub bwrap + stub claude with 0 claude spawns and no secret leakage', async () => {
    const dir = makeTempDir('goal-gen-probe-preflight-ok-');
    const stubBwrap = createStubBwrap(dir);
    const trapMarker = path.join(dir, 'claude-trap.log');
    createClaudeTrap(dir, trapMarker);

    const secretSentinel = 'sk-ant-secret-sentinel-do-not-leak';
    const res = await runPreflightProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: 'claude',
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}`,
        ANTHROPIC_API_KEY: secretSentinel,
      },
    });
    expect(res.verdict).toBe('preflight-ok');
    expect(res.ok).toBe(true);
    expect(res.spentUsd).toBe(0);
    expect(res.bwrap.ok).toBe(true);
    expect(res.claude.found).toBe(true);
    expect(res.credentials.apiKeyPresent).toBe(true);
    expect(res.mountTopology.workerArgs).toContain('--unshare-pid');
    expect(res.mountTopology.verifierArgs).toContain('--unshare-net');
    expect(JSON.stringify(res)).not.toContain(secretSentinel);
    expect(existsSync(trapMarker)).toBe(false);
  });

  it('enforces --preflight-only and all live-probe guards via subprocess without ever spawning claude', () => {
    const dir = makeTempDir('goal-gen-probe-cli-guards-');
    const binDir = path.join(dir, 'bin');
    mkdirSync(binDir);
    const trapMarker = path.join(dir, 'claude-trap.log');
    createClaudeTrap(binDir, trapMarker);

    // 1. Subprocess --preflight-only with missing bwrap -> exit 1, SANDBOX_UNAVAILABLE JSON
    const missingBwrapProc = runProbeSubprocess(['--preflight-only', '--bwrap-bin', path.join(dir, 'no-bwrap')], {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
    });
    expect(missingBwrapProc.status).toBe(1);
    const missingParsed = JSON.parse(missingBwrapProc.stdout) as { verdict: string; spentUsd: number; bwrap: { code: string } };
    expect(missingParsed.verdict).toBe('preflight-failed');
    expect(missingParsed.spentUsd).toBe(0);
    expect(missingParsed.bwrap.code).toBe('SANDBOX_UNAVAILABLE');
    expect(existsSync(trapMarker)).toBe(false);

    // 2. Subprocess --preflight-only with stub bwrap + trap claude -> exit 0, preflight-ok, 0 spawns
    createStubBwrap(binDir);
    const okProc = runProbeSubprocess(['--preflight-only'], {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
    });
    expect(okProc.status).toBe(0);
    const okParsed = JSON.parse(okProc.stdout) as { verdict: string; ok: boolean; spentUsd: number };
    expect(okParsed.verdict).toBe('preflight-ok');
    expect(okParsed.ok).toBe(true);
    expect(okParsed.spentUsd).toBe(0);
    expect(existsSync(trapMarker)).toBe(false);

    // 3. Live-mode subprocess invocations always fail closed with exit 2 (non-TTY / CI / missing confirm / invalid budget)
    const liveCases: readonly string[][] = [
      ['subscription', '--confirm-live-probe', '--max-budget-usd', '0.50'],
      ['api-key', '--confirm-live-probe', '--max-budget-usd', '0.50'],
      ['escape', '--confirm-live-probe', '--max-budget-usd', '0.50'],
      ['all', '--confirm-live-probe', '--max-budget-usd', '0.50'],
      ['subscription', '--max-budget-usd', '0.50'],
      ['subscription', '--confirm-live-probe'],
      ['subscription', '--confirm-live-probe', '--max-budget-usd', '9.99'],
    ];
    for (const argv of liveCases) {
      const proc = runProbeSubprocess(argv, {
        CI: 'true',
        PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
      });
      expect(proc.status, argv.join(' ')).toBe(2);
      expect(existsSync(trapMarker), argv.join(' ')).toBe(false);
    }

    // 4. Pre-existing --out refuses before doing anything and preserves file contents
    const existingOut = path.join(dir, 'already-exists.json');
    writeFileSync(existingOut, '{"keep":true}\n', 'utf8');
    const outProc = runProbeSubprocess(['--preflight-only', '--out', existingOut], {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
    });
    expect(outProc.status).toBe(2);
    expect(outProc.stderr).toContain('OUT_EXISTS');
    expect(readFileSync(existingOut, 'utf8')).toBe('{"keep":true}\n');
    expect(existsSync(trapMarker)).toBe(false);

    // 5. Missing parent directories for --out are created on write, not when a guard refuses
    const blockedOutDir = path.join(dir, 'blocked-parent', 'nested');
    const blockedOut = path.join(blockedOutDir, 'blocked.json');
    const blockedOutProc = runProbeSubprocess(
      ['subscription', '--confirm-live-probe', '--max-budget-usd', '0.50', '--out', blockedOut],
      {
        CI: 'true',
        PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
      },
    );
    expect(blockedOutProc.status).toBe(2);
    expect(existsSync(blockedOutDir)).toBe(false);

    const nestedOut = path.join(dir, 'nested', 'reports', 'preflight.json');
    const nestedOutProc = runProbeSubprocess(['--preflight-only', '--out', nestedOut], {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
    });
    expect(nestedOutProc.status).toBe(0);
    expect(existsSync(nestedOut)).toBe(true);
    const nestedWritten = JSON.parse(readFileSync(nestedOut, 'utf8')) as { verdict: string; spentUsd: number };
    expect(nestedWritten.verdict).toBe('preflight-ok');
    expect(nestedWritten.spentUsd).toBe(0);

    // 6. Empty --out is rejected as USAGE_ERROR
    const emptyOutProc = runProbeSubprocess(['--preflight-only', '--out', ''], {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
    });
    expect(emptyOutProc.status).toBe(2);
    expect(emptyOutProc.stderr).toContain('USAGE_ERROR');
    expect(existsSync(trapMarker)).toBe(false);
  });
});

describe.skipIf(!realBwrapProbe.ok)('real bwrap zero-spend probe paths (TBX-R35, CI ubuntu-latest)', () => {
  it('runs --preflight-only against real bwrap + stub claude with 0 spawns', async () => {
    const dir = makeTempDir('goal-gen-probe-real-preflight-');
    const trapMarker = path.join(dir, 'claude-trap.log');
    const claudeTrap = createClaudeTrap(dir, trapMarker);

    const res = await runPreflightProbe({ claudeBinary: claudeTrap });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe('preflight-ok');
    expect(res.spentUsd).toBe(0);
    expect(res.bwrap.ok).toBe(true);
    expect(existsSync(trapMarker)).toBe(false);
  });

  it('runs verify-offline inside real bwrap --unshare-net with roMounts EROFS and 0 claude spawns', async () => {
    const res = await runVerifyOfflineProbe();
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe('ok');
    expect(res.spentUsd).toBe(0);
    expect(res.sourceCanaryIntact).toBe(true);
  });
});
