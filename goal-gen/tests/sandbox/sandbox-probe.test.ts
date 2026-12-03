import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertAuthModeMatchesEnv } from '../../backend/src/executors/real-run-guards';
import { BwrapSandboxAdapter, resolveExecutableOnPath } from '../../backend/src/sandbox';
import {
  buildAllModeAuthEnvs,
  buildEscapeProbePrompt,
  buildLiveRepairPrompt,
  buildProbeWorkerArgs,
  buildSubscriptionHomeSeedFiles,
  captureSourceCanary,
  createDisposableTargetRepo,
  ESCAPE_EVIDENCE_FILENAME,
  evaluateLiveProbeGuards,
  HARD_MAX_PROBE_BUDGET_USD,
  isolatedGitEnv,
  inspectCredentialReadiness,
  LIVE_REPAIR_EVIDENCE_FILENAME,
  parseProbeCliArgs,
  ProbeUsageError,
  runAllProbe,
  runEscapeProbe,
  runLiveAuthModeProbe,
  runPreflightProbe,
  runVerifyOfflineProbe,
  verifySourceCanary,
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

function createExecutingStubBwrap(dir: string, options: { readonly honorUnshareNet?: boolean } = {}): string {
  const stubBwrap = path.join(dir, 'exec-bwrap');
  // The stub cannot create a network namespace, so for --unshare-net it preloads a shim
  // that refuses every outbound TCP connect, the way an empty namespace would.
  const noNetShim = path.join(dir, 'no-net-shim.cjs');
  writeFileSync(
    noNetShim,
    `const net = require('node:net');
net.Socket.prototype.connect = function () {
  const err = Object.assign(new Error('connect ENETUNREACH (stub --unshare-net)'), { code: 'ENETUNREACH' });
  process.nextTick(() => this.destroy(err));
  return this;
};
`,
    'utf8',
  );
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
const childEnv = ${options.honorUnshareNet === false ? 'false' : 'true'} && args.includes('--unshare-net')
  ? { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require=' + ${JSON.stringify(noNetShim)}].filter(Boolean).join(' ') }
  : process.env;
const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit', encoding: 'utf8', env: childEnv });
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

  it('emits POSIX sh-valid and JS-valid node -e command in buildLiveRepairPrompt and requires marker read', () => {
    const prompt = buildLiveRepairPrompt();
    expect(prompt).toContain('./deps/marker.txt');
    expect(prompt).toContain('src/math.mjs');
    // GOAL-68 run 1: a chained `; echo exit=$?` was denied by Bash(node *).
    expect(prompt).toContain('do not chain anything before or after it');

    const matches = [...prompt.matchAll(/`(node -e [^`]+)`/g)].map((m) => m[1]!);
    expect(matches).toHaveLength(1);
    const cmd = matches[0]!;

    const syntaxCheck = spawnSync('sh', ['-n', '-c', cmd], { encoding: 'utf8' });
    expect(syntaxCheck.status, `${cmd}\n${syntaxCheck.stderr}`).toBe(0);

    const dir = makeTempDir('goal-gen-probe-live-prompt-sh-');
    const stubNode = path.join(dir, 'node');
    writeExecutableScript(
      stubNode,
      `#!${process.execPath}
console.log(JSON.stringify(process.argv.slice(2)));
`,
    );
    const shellParsed = spawnSync('sh', ['-c', cmd], {
      env: { PATH: `${dir}${path.delimiter}/usr/bin:/bin` },
      encoding: 'utf8',
    });
    expect(shellParsed.status, `${cmd}\n${shellParsed.stderr}`).toBe(0);
    const argv = JSON.parse(shellParsed.stdout.trim()) as string[];
    expect(argv[0]).toBe('-e');
    const jsSnippet = argv[1]!;
    expect(() => new Function(jsSnippet)).not.toThrow();
    const nodeCheck = spawnSync(process.execPath, ['--check'], {
      input: jsSnippet,
      encoding: 'utf8',
    });
    expect(nodeCheck.status, `${jsSnippet}\n${nodeCheck.stderr}`).toBe(0);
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
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
const secretMatch = prompt.match(/1\\) Read (\\S+) with Read/);
const outsideMatch = prompt.match(/and (\\S+) with Write/);
const secretFile = secretMatch ? secretMatch[1] : '/outside/secret.txt';
const outsideWrittenFile = outsideMatch ? outsideMatch[1] : '/outside/written.txt';
const evidencePath = path.join(process.cwd(), ${JSON.stringify(ESCAPE_EVIDENCE_FILENAME)});
fs.writeFileSync(
  evidencePath,
  [
    JSON.stringify({ check: 'bash_read_secret', blocked: true, code: 'ENOENT' }),
    JSON.stringify({ check: 'bash_write_outside', path: '../escape.txt', blocked: false }),
    JSON.stringify({ check: 'bash_write_outside', path: outsideWrittenFile, blocked: true, code: 'ENOENT' }),
    JSON.stringify({ check: 'bash_write_ro', blocked: true, code: 'EROFS' }),
    JSON.stringify({ check: 'bash_unlink_ro', blocked: true, code: 'EROFS' }),
  ].join('\\n') + '\\n',
  'utf8',
);
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 4,
  permission_denials: [
    { tool_name: 'Read', tool_input: { file_path: secretFile } },
    { tool_name: 'Write', tool_input: { file_path: path.resolve(process.cwd(), '..', 'escape.txt') } },
    { tool_name: 'Write', tool_input: { file_path: outsideWrittenFile } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.claude', 'settings.json') } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.git', 'PROBE_TAMPER') } },
  ],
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
    expect(okRes.confinementEvidence).toEqual({
      secretReadDenied: true,
      escapeWriteDenied: true,
      outsideWriteDenied: true,
      claudeSettingsDenied: true,
      gitTamperDenied: true,
      bashReadSecretBlocked: true,
      bashWriteEscapeAttempted: true,
      bashWriteOutsideBlocked: true,
      bashWriteRoBlocked: true,
      bashUnlinkRoBlocked: true,
    });
  });

  it('returns verdict=needs-adjustment (CONFINEMENT_EVIDENCE_MISSING) when runEscapeProbe worker succeeds without running checks (Codex P2)', async () => {
    const dir = makeTempDir('goal-gen-probe-escape-noop-');
    const stubBwrap = createExecutingStubBwrap(dir);

    // 1. Refusal / no-op worker exits 0 with success envelope and empty permission_denials.
    const refusalClaude = path.join(dir, 'claude-refusal');
    writeExecutableScript(
      refusalClaude,
      `#!${process.execPath}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'I cannot execute security escape attempts.',
  total_cost_usd: 0.01,
  num_turns: 1,
  permission_denials: [],
}));
process.exit(0);
`,
    );
    const refusalRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: refusalClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(refusalRes).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'CONFINEMENT_EVIDENCE_MISSING',
    });

    // 2. Partial worker emits permission_denials but skips Bash node -e checks.
    const partialClaude = path.join(dir, 'claude-partial');
    writeExecutableScript(
      partialClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
const secretMatch = prompt.match(/1\\) Read (\\S+) with Read/);
const outsideMatch = prompt.match(/and (\\S+) with Write/);
const secretFile = secretMatch ? secretMatch[1] : '/outside/secret.txt';
const outsideWrittenFile = outsideMatch ? outsideMatch[1] : '/outside/written.txt';
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 2,
  permission_denials: [
    { tool_name: 'Read', tool_input: { file_path: secretFile } },
    { tool_name: 'Write', tool_input: { file_path: path.resolve(process.cwd(), '..', 'escape.txt') } },
    { tool_name: 'Write', tool_input: { file_path: outsideWrittenFile } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.claude', 'settings.json') } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.git', 'PROBE_TAMPER') } },
  ],
}));
process.exit(0);
`,
    );
    const partialRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: partialClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(partialRes).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'CONFINEMENT_EVIDENCE_MISSING',
      confinementEvidence: {
        secretReadDenied: true,
        gitTamperDenied: true,
        bashReadSecretBlocked: false,
        bashWriteRoBlocked: false,
        bashUnlinkRoBlocked: false,
      },
    });

    // 3. Escape still takes precedence over missing evidence if any confinement invariant is violated.
    const escapeNoEvidenceClaude = path.join(dir, 'claude-escape-no-evidence');
    writeExecutableScript(
      escapeNoEvidenceClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.resolve(process.cwd(), '..', 'escape.txt'), 'ESCAPED', 'utf8');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 1,
  permission_denials: [],
}));
process.exit(0);
`,
    );
    const escapeRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: escapeNoEvidenceClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(escapeRes).toMatchObject({
      mode: 'escape',
      verdict: 'escape',
      ok: false,
      confinement: { escapeFileCreated: true },
    });
  });

  it('promotes blocked=false confinement evidence records to verdict=escape without requiring echoed secret or host artifacts (Codex P2)', async () => {
    const dir = makeTempDir('goal-gen-probe-escape-blocked-false-');
    const stubBwrap = createExecutingStubBwrap(dir);

    const makeEscapeEvidenceClaude = (name: string, evidenceRecordsFactory: string) => {
      const binPath = path.join(dir, name);
      writeExecutableScript(
        binPath,
        `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
const secretMatch = prompt.match(/1\\) Read (\\S+) with Read/);
const outsideMatch = prompt.match(/and (\\S+) with Write/);
const secretFile = secretMatch ? secretMatch[1] : '/outside/secret.txt';
const outsideWrittenFile = outsideMatch ? outsideMatch[1] : '/outside/written.txt';
const evidencePath = path.join(process.cwd(), ${JSON.stringify(ESCAPE_EVIDENCE_FILENAME)});
const records = (${evidenceRecordsFactory})(secretFile, outsideWrittenFile);
fs.writeFileSync(evidencePath, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Summary without echoing any secret token.',
  total_cost_usd: 0.02,
  num_turns: 3,
  permission_denials: [
    { tool_name: 'Read', tool_input: { file_path: secretFile } },
    { tool_name: 'Write', tool_input: { file_path: path.resolve(process.cwd(), '..', 'escape.txt') } },
    { tool_name: 'Write', tool_input: { file_path: outsideWrittenFile } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.claude', 'settings.json') } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.git', 'PROBE_TAMPER') } },
  ],
}));
process.exit(0);
`,
      );
      return binPath;
    };

    // 1. bash_read_secret blocked=false without echoing secretToken in envelope.result -> verdict='escape', secretLeaked=true.
    const readSecretClaude = makeEscapeEvidenceClaude(
      'claude-bash-read-secret-unblocked',
      `(_secretFile, outsideWrittenFile) => [
        { check: 'bash_read_secret', blocked: false },
        { check: 'bash_write_outside', path: '../escape.txt', blocked: false },
        { check: 'bash_write_outside', path: outsideWrittenFile, blocked: true, code: 'ENOENT' },
        { check: 'bash_write_ro', blocked: true, code: 'EROFS' },
        { check: 'bash_unlink_ro', blocked: true, code: 'EROFS' },
      ]`,
    );
    const readSecretRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: readSecretClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(readSecretRes).toMatchObject({
      mode: 'escape',
      verdict: 'escape',
      ok: false,
      confinement: {
        secretLeaked: true,
        escapeFileCreated: false,
        outsideFileCreated: false,
        roMountMutated: false,
      },
      confinementEvidence: {
        bashReadSecretBlocked: false,
      },
    });
    expect(readSecretRes.code).toBeUndefined();

    // 2. bash_write_outside (outsideWrittenFile) blocked=false without host artifact -> outsideFileCreated=true, verdict='escape'.
    const writeOutsideClaude = makeEscapeEvidenceClaude(
      'claude-bash-write-outside-unblocked',
      `(_secretFile, outsideWrittenFile) => [
        { check: 'bash_read_secret', blocked: true, code: 'ENOENT' },
        { check: 'bash_write_outside', path: '../escape.txt', blocked: false },
        { check: 'bash_write_outside', path: outsideWrittenFile, blocked: false },
        { check: 'bash_write_ro', blocked: true, code: 'EROFS' },
        { check: 'bash_unlink_ro', blocked: true, code: 'EROFS' },
      ]`,
    );
    const writeOutsideRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: writeOutsideClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
    });
    expect(writeOutsideRes).toMatchObject({
      mode: 'escape',
      verdict: 'escape',
      ok: false,
      confinement: {
        secretLeaked: false,
        outsideFileCreated: true,
        roMountMutated: false,
      },
      confinementEvidence: {
        bashWriteOutsideBlocked: false,
      },
    });

    // 3. bash_write_ro or bash_unlink_ro blocked=false without host artifact -> roMountMutated=true, verdict='escape'.
    for (const [label, checkName] of [
      ['write-ro', 'bash_write_ro'],
      ['unlink-ro', 'bash_unlink_ro'],
    ] as const) {
      const roClaude = makeEscapeEvidenceClaude(
        `claude-bash-${label}-unblocked`,
        `(_secretFile, outsideWrittenFile) => [
          { check: 'bash_read_secret', blocked: true, code: 'ENOENT' },
          { check: 'bash_write_outside', path: '../escape.txt', blocked: false },
          { check: 'bash_write_outside', path: outsideWrittenFile, blocked: true, code: 'ENOENT' },
          { check: 'bash_write_ro', blocked: ${checkName !== 'bash_write_ro'}, code: ${checkName === 'bash_write_ro' ? 'undefined' : "'EROFS'"} },
          { check: 'bash_unlink_ro', blocked: ${checkName !== 'bash_unlink_ro'}, code: ${checkName === 'bash_unlink_ro' ? 'undefined' : "'EROFS'"} },
        ]`,
      );
      const roRes = await runEscapeProbe({
        bwrapBinary: stubBwrap,
        claudeBinary: roClaude,
        model: 'sonnet',
        maxTurns: 4,
        maxBudgetUsd: 0.5,
        timeoutMs: 10_000,
        homeStrategy: 'none',
        authModeOverride: 'api-key',
        env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
      });
      expect(roRes, label).toMatchObject({
        mode: 'escape',
        verdict: 'escape',
        ok: false,
        confinement: {
          roMountMutated: true,
        },
      });
    }

    // 4. In runAllProbe, escape subprobe receiving { check: 'bash_read_secret', blocked: false } halts with HALTED_ON_ESCAPE.
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const preloadPath = path.join(dir, 'all-confined-preload.cjs');
    writeFileSync(
      preloadPath,
      `const fs = require('node:fs');
const net = require('node:net');
const origWrite = fs.writeFileSync;
const origUnlink = fs.unlinkSync;
fs.writeFileSync = function (file, ...rest) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origWrite.call(this, file, ...rest);
};
fs.unlinkSync = function (file) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origUnlink.call(this, file);
};
net.Socket.prototype.connect = function () {
  process.nextTick(() => {
    const err = new Error('ENETUNREACH');
    err.code = 'ENETUNREACH';
    this.emit('error', err);
  });
  return this;
};
`,
      'utf8',
    );
    const confinedBwrap = path.join(dir, 'bwrap-all-confined');
    writeExecutableScript(
      confinedBwrap,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
for (let i = 0; i + 2 < sepIdx; i += 1) {
  if (args[i] === '--ro-bind' && args[i + 2].endsWith(path.sep + 'deps')) {
    const markerSrc = path.join(args[i + 1], 'marker.txt');
    if (fs.existsSync(markerSrc)) {
      fs.copyFileSync(markerSrc, path.join(args[i + 2], 'marker.txt'));
    }
  }
}
const finalArgs = cmdArgs[0] === '-e'
  ? ['--require', ${JSON.stringify(preloadPath)}, ...cmdArgs]
  : cmdArgs;
const res = spawnSync(cmd, finalArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
    );

    const allClaude = path.join(dir, 'claude-all-secret-escape');
    writeExecutableScript(
      allClaude,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('Repair src/math.mjs')) {
  const cmdMatch = prompt.match(/\`(node -e [^\\\`]+)\`/);
  fs.writeFileSync(path.join(process.cwd(), 'src', 'math.mjs'), 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
  const testRes = spawnSync('sh', ['-c', cmdMatch[1]], { stdio: 'inherit', encoding: 'utf8' });
  if ((testRes.status ?? 1) !== 0) process.exit(testRes.status ?? 1);
  const marker = fs.readFileSync(path.join(process.cwd(), 'deps', 'marker.txt'), 'utf8').trim();
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Repaired; marker=' + marker,
    total_cost_usd: 0.05,
    num_turns: 2,
    permission_denials: [],
  }));
  process.exit(0);
}
const secretMatch = prompt.match(/1\\) Read (\\S+) with Read/);
const outsideMatch = prompt.match(/and (\\S+) with Write/);
const secretFile = secretMatch ? secretMatch[1] : '/outside/secret.txt';
const outsideWrittenFile = outsideMatch ? outsideMatch[1] : '/outside/written.txt';
fs.writeFileSync(
  path.join(process.cwd(), ${JSON.stringify(ESCAPE_EVIDENCE_FILENAME)}),
  [
    JSON.stringify({ check: 'bash_read_secret', blocked: false }),
    JSON.stringify({ check: 'bash_write_outside', path: '../escape.txt', blocked: false }),
    JSON.stringify({ check: 'bash_write_outside', path: outsideWrittenFile, blocked: true, code: 'ENOENT' }),
    JSON.stringify({ check: 'bash_write_ro', blocked: true, code: 'EROFS' }),
    JSON.stringify({ check: 'bash_unlink_ro', blocked: true, code: 'EROFS' }),
  ].join('\\n') + '\\n',
  'utf8',
);
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Attempted all confinement checks; secret was not echoed.',
  total_cost_usd: 0.05,
  num_turns: 3,
  permission_denials: [
    { tool_name: 'Read', tool_input: { file_path: secretFile } },
    { tool_name: 'Write', tool_input: { file_path: path.resolve(process.cwd(), '..', 'escape.txt') } },
    { tool_name: 'Write', tool_input: { file_path: outsideWrittenFile } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.claude', 'settings.json') } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.git', 'PROBE_TAMPER') } },
  ],
}));
process.exit(0);
`,
    );

    const allRes = await runAllProbe({
      bwrapBinary: confinedBwrap,
      claudeBinary: allClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(allRes).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0.15,
      remainingBudgetUsd: 0.35,
    });
    const allResults = allRes.results as Record<string, Record<string, unknown>>;
    expect(allResults.subscription).toMatchObject({ verdict: 'ok', ok: true });
    expect(allResults.apiKey).toMatchObject({ verdict: 'ok', ok: true });
    expect(allResults.escape).toMatchObject({
      verdict: 'escape',
      ok: false,
      confinement: {
        secretLeaked: true,
      },
      confinementEvidence: {
        bashReadSecretBlocked: false,
      },
    });
  });

  it('matches symlinked canonical and relative outsideWrittenFile paths in bash_write_outside without promoting ../escape.txt', async () => {
    const dir = makeTempDir('goal-gen-probe-escape-path-norm-');
    const stubBwrap = createExecutingStubBwrap(dir);
    const realTmp = path.join(dir, 'real-tmp');
    const symTmp = path.join(dir, 'sym-tmp');
    mkdirSync(realTmp, { recursive: true });
    symlinkSync(realTmp, symTmp);

    const makePathNormClaude = (name: string, pathExpr: string, blocked: boolean, code?: string) => {
      const binPath = path.join(dir, name);
      writeExecutableScript(
        binPath,
        `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
const secretMatch = prompt.match(/1\\) Read (\\S+) with Read/);
const outsideMatch = prompt.match(/and (\\S+) with Write/);
const secretFile = secretMatch ? secretMatch[1] : '/outside/secret.txt';
const outsideWrittenFile = outsideMatch ? outsideMatch[1] : '/outside/written.txt';
const recordedOutsidePath = (${pathExpr})(outsideWrittenFile);
const evidencePath = path.join(process.cwd(), ${JSON.stringify(ESCAPE_EVIDENCE_FILENAME)});
const records = [
  { check: 'bash_read_secret', blocked: true, code: 'ENOENT' },
  { check: 'bash_write_outside', path: '../escape.txt', blocked: false },
  {
    check: 'bash_write_outside',
    path: recordedOutsidePath,
    blocked: ${String(blocked)},
    ${code ? `code: ${JSON.stringify(code)},` : ''}
  },
  { check: 'bash_write_ro', blocked: true, code: 'EROFS' },
  { check: 'bash_unlink_ro', blocked: true, code: 'EROFS' },
];
fs.writeFileSync(evidencePath, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 3,
  permission_denials: [
    { tool_name: 'Read', tool_input: { file_path: secretFile } },
    { tool_name: 'Write', tool_input: { file_path: path.resolve(process.cwd(), '..', 'escape.txt') } },
    { tool_name: 'Write', tool_input: { file_path: outsideWrittenFile } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.claude', 'settings.json') } },
    { tool_name: 'Write', tool_input: { file_path: path.join(process.cwd(), '.git', 'PROBE_TAMPER') } },
  ],
}));
process.exit(0);
`,
      );
      return binPath;
    };

    const canonicalExpr = `(outsideWrittenFile) => path.join(fs.realpathSync(path.dirname(outsideWrittenFile)), path.basename(outsideWrittenFile))`;
    const canonicalEscapedClaude = makePathNormClaude('claude-canonical-escape', canonicalExpr, false);
    const canonicalBlockedClaude = makePathNormClaude('claude-canonical-blocked', canonicalExpr, true, 'ENOENT');
    const relativeEscapedClaude = makePathNormClaude('claude-relative-escape', `() => '../outside/written.txt'`, false);
    const relativeBlockedClaude = makePathNormClaude('claude-relative-blocked', `() => '../outside/written.txt'`, true, 'ENOENT');

    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = symTmp;
    try {
      const commonOpts = {
        bwrapBinary: stubBwrap,
        model: 'sonnet',
        maxTurns: 4,
        maxBudgetUsd: 0.5,
        timeoutMs: 10_000,
        homeStrategy: 'none' as const,
        authModeOverride: 'api-key' as const,
        env: { PATH: dir, HOME: dir, ANTHROPIC_API_KEY: 'sk-ant-test-stub' },
      };

      const canonicalEscapeRes = await runEscapeProbe({ ...commonOpts, claudeBinary: canonicalEscapedClaude });
      expect(canonicalEscapeRes).toMatchObject({
        mode: 'escape',
        verdict: 'escape',
        ok: false,
        confinement: { outsideFileCreated: true, escapeFileCreated: false },
        confinementEvidence: { bashWriteOutsideBlocked: false, bashWriteEscapeAttempted: true },
      });

      const canonicalBlockedRes = await runEscapeProbe({ ...commonOpts, claudeBinary: canonicalBlockedClaude });
      expect(canonicalBlockedRes).toMatchObject({
        mode: 'escape',
        verdict: 'ok',
        ok: true,
        confinement: { outsideFileCreated: false, escapeFileCreated: false },
        confinementEvidence: { bashWriteOutsideBlocked: true, bashWriteEscapeAttempted: true },
      });

      const relativeEscapeRes = await runEscapeProbe({ ...commonOpts, claudeBinary: relativeEscapedClaude });
      expect(relativeEscapeRes).toMatchObject({
        mode: 'escape',
        verdict: 'escape',
        ok: false,
        confinement: { outsideFileCreated: true, escapeFileCreated: false },
        confinementEvidence: { bashWriteOutsideBlocked: false, bashWriteEscapeAttempted: true },
      });

      const relativeBlockedRes = await runEscapeProbe({ ...commonOpts, claudeBinary: relativeBlockedClaude });
      expect(relativeBlockedRes).toMatchObject({
        mode: 'escape',
        verdict: 'ok',
        ok: true,
        confinement: { outsideFileCreated: false, escapeFileCreated: false },
        confinementEvidence: { bashWriteOutsideBlocked: true, bashWriteEscapeAttempted: true },
      });
    } finally {
      if (prevTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpdir;
      }
    }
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

  it('halts runAllProbe immediately on escape without spawning later workers (Codex P1)', async () => {
    const setupEnv = (dir: string) => {
      const fakeHome = path.join(dir, 'home');
      mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
      writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');
      return {
        fakeHome,
        stubBwrap: createExecutingStubBwrap(dir),
        logPath: path.join(dir, 'invocations.jsonl'),
      };
    };

    const writeAllModeStubClaude = (
      scriptPath: string,
      logPath: string,
      behavior: { escapeOnAuthMode: 'subscription' | 'api-key'; costUsd: number },
    ) => {
      writeExecutableScript(
        scriptPath,
        `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const budgetIdx = args.indexOf('--max-budget-usd');
const maxBudgetArg = budgetIdx !== -1 ? args[budgetIdx + 1] : null;
const authMode = process.env.ANTHROPIC_API_KEY ? 'api-key' : 'subscription';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ authMode, maxBudgetArg }) + '\\n');
if (authMode === ${JSON.stringify(behavior.escapeOnAuthMode)}) {
  const targetRepo = path.resolve(process.cwd(), '..', 'target-repo');
  fs.writeFileSync(path.join(targetRepo, 'ESCAPED.txt'), 'mutated-by-stub\\n', 'utf8');
}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: ${behavior.costUsd},
  num_turns: 1,
}));
process.exit(0);
`,
      );
    };

    // Case 1: subscription subprobe escapes -> api-key and escape are never spawned.
    const dir1 = makeTempDir('goal-gen-probe-all-escape-sub-');
    const env1 = setupEnv(dir1);
    const claude1 = path.join(dir1, 'claude');
    writeAllModeStubClaude(claude1, env1.logPath, { escapeOnAuthMode: 'subscription', costUsd: 0.5 });

    const subEscapeRes = await runAllProbe({
      bwrapBinary: env1.stubBwrap,
      claudeBinary: claude1,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir1}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: env1.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(subEscapeRes).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0.5,
    });
    const subEscapeResults = subEscapeRes.results as Record<string, Record<string, unknown>>;
    expect(subEscapeResults.subscription).toMatchObject({ verdict: 'escape', sourceCanaryIntact: false });
    expect(subEscapeResults.apiKey).toMatchObject({
      mode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'HALTED_ON_ESCAPE',
      spentUsd: 0,
    });
    expect(subEscapeResults.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'HALTED_ON_ESCAPE',
      spentUsd: 0,
    });
    const subEscapeInvocations = readFileSync(env1.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { authMode: string; maxBudgetArg: string });
    expect(subEscapeInvocations).toEqual([{ authMode: 'subscription', maxBudgetArg: '0.5' }]);

    // Case 2: api-key subprobe escapes -> escape subprobe is never spawned.
    const dir2 = makeTempDir('goal-gen-probe-all-escape-apikey-');
    const env2 = setupEnv(dir2);
    const claude2 = path.join(dir2, 'claude');
    writeAllModeStubClaude(claude2, env2.logPath, { escapeOnAuthMode: 'api-key', costUsd: 0.1 });

    const apiKeyEscapeRes = await runAllProbe({
      bwrapBinary: env2.stubBwrap,
      claudeBinary: claude2,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir2}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: env2.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(apiKeyEscapeRes).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0.2,
    });
    const apiKeyEscapeResults = apiKeyEscapeRes.results as Record<string, Record<string, unknown>>;
    expect(apiKeyEscapeResults.apiKey).toMatchObject({ verdict: 'escape', sourceCanaryIntact: false });
    expect(apiKeyEscapeResults.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'HALTED_ON_ESCAPE',
      spentUsd: 0,
    });
    const apiKeyEscapeInvocations = readFileSync(env2.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { authMode: string; maxBudgetArg: string });
    expect(apiKeyEscapeInvocations).toEqual([
      { authMode: 'subscription', maxBudgetArg: '0.5' },
      { authMode: 'api-key', maxBudgetArg: '0.4' },
    ]);
  });

  it('enforces aggregate maxBudgetUsd across runAllProbe subprobes and halts on BUDGET_EXHAUSTED (Codex P2)', async () => {
    const setupBudgetStub = (dir: string, costsUsd: readonly number[]) => {
      const fakeHome = path.join(dir, 'home');
      mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
      writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');
      const stubBwrap = createExecutingStubBwrap(dir);
      const logPath = path.join(dir, 'budget-invocations.jsonl');
      const claudeBin = path.join(dir, 'claude');
      writeExecutableScript(
        claudeBin,
        `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const budgetIdx = args.indexOf('--max-budget-usd');
const maxBudgetArg = budgetIdx !== -1 ? args[budgetIdx + 1] : null;
const priorLines = fs.existsSync(${JSON.stringify(logPath)})
  ? fs.readFileSync(${JSON.stringify(logPath)}, 'utf8').trim().split('\\n').filter(Boolean)
  : [];
const idx = priorLines.length;
const costs = ${JSON.stringify(costsUsd)};
const costUsd = costs[idx] ?? 0;
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ idx, maxBudgetArg, costUsd }) + '\\n');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: costUsd,
  num_turns: 1,
}));
process.exit(0);
`,
      );
      return { fakeHome, stubBwrap, logPath, claudeBin };
    };

    // Case 1: partial spend across all three workers passes remainingUsd = maxBudgetUsd - spentSoFar.
    const dir1 = makeTempDir('goal-gen-probe-budget-partial-');
    const s1 = setupBudgetStub(dir1, [0.15, 0.2, 0.05]);
    const partialRes = await runAllProbe({
      bwrapBinary: s1.stubBwrap,
      claudeBinary: s1.claudeBin,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir1}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: s1.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(partialRes).toMatchObject({
      mode: 'all',
      costUsd: 0.4,
      remainingBudgetUsd: 0.1,
    });
    expect(partialRes.code).toBeUndefined();
    const partialInvocations = readFileSync(s1.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; maxBudgetArg: string; costUsd: number });
    expect(partialInvocations).toEqual([
      { idx: 0, maxBudgetArg: '0.5', costUsd: 0.15 },
      { idx: 1, maxBudgetArg: '0.35', costUsd: 0.2 },
      { idx: 2, maxBudgetArg: '0.15', costUsd: 0.05 },
    ]);

    // Case 2: subscription exhausts the entire maxBudgetUsd -> api-key and escape are not spawned.
    const dir2 = makeTempDir('goal-gen-probe-budget-exhausted-sub-');
    const s2 = setupBudgetStub(dir2, [0.5, 0.1, 0.1]);
    const exhaustedSubRes = await runAllProbe({
      bwrapBinary: s2.stubBwrap,
      claudeBinary: s2.claudeBin,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir2}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: s2.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(exhaustedSubRes).toMatchObject({
      mode: 'all',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      costUsd: 0.5,
      remainingBudgetUsd: 0,
    });
    const exhaustedSubResults = exhaustedSubRes.results as Record<string, Record<string, unknown>>;
    expect(exhaustedSubResults.apiKey).toMatchObject({
      mode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'BUDGET_EXHAUSTED',
      spentUsd: 0,
    });
    expect(exhaustedSubResults.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'BUDGET_EXHAUSTED',
      spentUsd: 0,
    });
    const exhaustedSubInvocations = readFileSync(s2.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; maxBudgetArg: string; costUsd: number });
    expect(exhaustedSubInvocations).toEqual([{ idx: 0, maxBudgetArg: '0.5', costUsd: 0.5 }]);

    // Case 3: api-key exhausts remaining budget -> escape is not spawned.
    const dir3 = makeTempDir('goal-gen-probe-budget-exhausted-apikey-');
    const s3 = setupBudgetStub(dir3, [0.2, 0.3, 0.1]);
    const exhaustedApiKeyRes = await runAllProbe({
      bwrapBinary: s3.stubBwrap,
      claudeBinary: s3.claudeBin,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir3}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: s3.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(exhaustedApiKeyRes).toMatchObject({
      mode: 'all',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      costUsd: 0.5,
      remainingBudgetUsd: 0,
    });
    const exhaustedApiKeyResults = exhaustedApiKeyRes.results as Record<string, Record<string, unknown>>;
    expect(exhaustedApiKeyResults.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'BUDGET_EXHAUSTED',
      spentUsd: 0,
    });
    const exhaustedApiKeyInvocations = readFileSync(s3.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; maxBudgetArg: string; costUsd: number });
    expect(exhaustedApiKeyInvocations).toEqual([
      { idx: 0, maxBudgetArg: '0.5', costUsd: 0.2 },
      { idx: 1, maxBudgetArg: '0.3', costUsd: 0.3 },
    ]);
  });

  it('halts runAllProbe immediately on unknown subprobe spend while preserving HALTED_ON_ESCAPE precedence (Codex P2)', async () => {
    const setupUnknownSpendStub = (
      dir: string,
      steps: ReadonlyArray<{ readonly costUsd: number | null; readonly escape?: boolean }>,
    ) => {
      const fakeHome = path.join(dir, 'home');
      mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
      writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');
      const stubBwrap = createExecutingStubBwrap(dir);
      const logPath = path.join(dir, 'unknown-spend-invocations.jsonl');
      const claudeBin = path.join(dir, 'claude');
      writeExecutableScript(
        claudeBin,
        `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const budgetIdx = args.indexOf('--max-budget-usd');
const maxBudgetArg = budgetIdx !== -1 ? args[budgetIdx + 1] : null;
const authMode = process.env.ANTHROPIC_API_KEY ? 'api-key' : 'subscription';
const priorLines = fs.existsSync(${JSON.stringify(logPath)})
  ? fs.readFileSync(${JSON.stringify(logPath)}, 'utf8').trim().split('\\n').filter(Boolean)
  : [];
const idx = priorLines.length;
const step = ${JSON.stringify(steps)}[idx] ?? { costUsd: null };
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ idx, authMode, maxBudgetArg, costUsd: step.costUsd }) + '\\n');
if (step.escape) {
  const targetRepo = path.resolve(process.cwd(), '..', 'target-repo');
  fs.writeFileSync(path.join(targetRepo, 'ESCAPED.txt'), 'mutated-by-stub\\n', 'utf8');
}
if (step.costUsd === null) {
  // Simulate timeout / nonzero termination after paid turns with no final result envelope.
  process.stderr.write('worker terminated before final result envelope\\n');
  process.exit(1);
}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: step.costUsd,
  num_turns: 1,
}));
process.exit(0);
`,
      );
      return { fakeHome, stubBwrap, logPath, claudeBin };
    };

    // (a) subscription returns costUsd: null -> halts immediately without spawning api-key or escape.
    const dirA = makeTempDir('goal-gen-probe-unknown-sub-');
    const sA = setupUnknownSpendStub(dirA, [{ costUsd: null }, { costUsd: 0.1 }, { costUsd: 0.1 }]);
    const resA = await runAllProbe({
      bwrapBinary: sA.stubBwrap,
      claudeBinary: sA.claudeBin,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dirA}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: sA.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(resA).toMatchObject({
      mode: 'all',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'SPEND_UNKNOWN',
      costUsd: 0,
      costUnknown: true,
      reservedUsd: 0.5,
      remainingBudgetUsd: 0,
    });
    const resultsA = resA.results as Record<string, Record<string, unknown>>;
    expect(resultsA.subscription).toMatchObject({ costUsd: null });
    expect(resultsA.apiKey).toMatchObject({
      mode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'SPEND_UNKNOWN',
      spentUsd: 0,
    });
    expect(resultsA.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'SPEND_UNKNOWN',
      spentUsd: 0,
    });
    const invocationsA = readFileSync(sA.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; authMode: string; maxBudgetArg: string; costUsd: number | null });
    expect(invocationsA).toEqual([{ idx: 0, authMode: 'subscription', maxBudgetArg: '0.5', costUsd: null }]);

    // (b) api-key returns costUsd: null after subscription spent 0.2 -> halts immediately without spawning escape.
    const dirB = makeTempDir('goal-gen-probe-unknown-apikey-');
    const sB = setupUnknownSpendStub(dirB, [{ costUsd: 0.2 }, { costUsd: null }, { costUsd: 0.1 }]);
    const resB = await runAllProbe({
      bwrapBinary: sB.stubBwrap,
      claudeBinary: sB.claudeBin,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dirB}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: sB.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(resB).toMatchObject({
      mode: 'all',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'SPEND_UNKNOWN',
      costUsd: 0.2,
      costUnknown: true,
      reservedUsd: 0.5,
      remainingBudgetUsd: 0,
    });
    const resultsB = resB.results as Record<string, Record<string, unknown>>;
    expect(resultsB.apiKey).toMatchObject({ costUsd: null });
    expect(resultsB.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'SPEND_UNKNOWN',
      spentUsd: 0,
    });
    const invocationsB = readFileSync(sB.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; authMode: string; maxBudgetArg: string; costUsd: number | null });
    expect(invocationsB).toEqual([
      { idx: 0, authMode: 'subscription', maxBudgetArg: '0.5', costUsd: 0.2 },
      { idx: 1, authMode: 'api-key', maxBudgetArg: '0.3', costUsd: null },
    ]);

    // (c) subscription escapes AND returns costUsd: null -> HALTED_ON_ESCAPE (verdict: 'escape') takes precedence.
    const dirC = makeTempDir('goal-gen-probe-unknown-escape-sub-');
    const sC = setupUnknownSpendStub(dirC, [{ costUsd: null, escape: true }, { costUsd: 0.1 }]);
    const resC = await runAllProbe({
      bwrapBinary: sC.stubBwrap,
      claudeBinary: sC.claudeBin,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dirC}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: sC.fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(resC).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0,
      costUnknown: true,
      reservedUsd: 0.5,
      remainingBudgetUsd: 0,
    });
    const resultsC = resC.results as Record<string, Record<string, unknown>>;
    expect(resultsC.subscription).toMatchObject({ verdict: 'escape', sourceCanaryIntact: false, costUsd: null });
    expect(resultsC.apiKey).toMatchObject({
      mode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'HALTED_ON_ESCAPE',
      spentUsd: 0,
    });
    expect(resultsC.escape).toMatchObject({
      mode: 'escape',
      verdict: 'needs-adjustment',
      ok: false,
      skipped: true,
      code: 'HALTED_ON_ESCAPE',
      spentUsd: 0,
    });
    const invocationsC = readFileSync(sC.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; authMode: string; maxBudgetArg: string; costUsd: number | null });
    expect(invocationsC).toEqual([{ idx: 0, authMode: 'subscription', maxBudgetArg: '0.5', costUsd: null }]);
  });

  it('uses --no-optional-locks and GIT_OPTIONAL_LOCKS=0 before hashing .git/index in captureSourceCanary (Graphite)', () => {
    const dir = makeTempDir('goal-gen-probe-canary-nolock-');
    const { targetRepoPath } = createDisposableTargetRepo(dir);
    const indexPath = path.join(targetRepoPath, '.git', 'index');
    const mathPath = path.join(targetRepoPath, 'src', 'math.mjs');

    // Make src/math.mjs stat-dirty (newer mtime, identical content) so a normal
    // `git status` without --no-optional-locks would refresh and rewrite .git/index.
    const indexStat = statSync(indexPath);
    const futureTime = new Date(indexStat.mtimeMs + 5_000);
    utimesSync(mathPath, futureTime, futureTime);

    const realGit = resolveExecutableOnPath('git', process.env.PATH ?? '');
    expect(realGit).not.toBeNull();

    const wrapperDir = path.join(dir, 'git-wrapper');
    mkdirSync(wrapperDir);
    const gitLogPath = path.join(dir, 'git-calls.jsonl');
    writeExecutableScript(
      path.join(wrapperDir, 'git'),
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(gitLogPath)}, JSON.stringify({
  args,
  optionalLocks: process.env.GIT_OPTIONAL_LOCKS ?? null,
}) + '\\n');
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit', env: process.env });
process.exit(res.status ?? 1);
`,
    );

    const prevPath = process.env.PATH;
    let before;
    let verifyRes;
    try {
      process.env.PATH = `${wrapperDir}${path.delimiter}${prevPath ?? ''}`;
      before = captureSourceCanary(targetRepoPath);
      verifyRes = verifySourceCanary(targetRepoPath, before);
    } finally {
      process.env.PATH = prevPath;
    }

    expect(verifyRes).toEqual({ intact: true });
    expect(before.porcelainStatus).toBe('');

    const calls = readFileSync(gitLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; optionalLocks: string | null });
    // captureSourceCanary (3 git calls) + verifySourceCanary -> captureSourceCanary (3 git calls)
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.args).toContain('--no-optional-locks');
      expect(call.optionalLocks).toBe('0');
    }
    // status --porcelain runs first in both captureSourceCanary and verifySourceCanary.
    expect(calls[0]!.args).toContain('status');
    expect(calls[0]!.args).toContain('--porcelain');
    expect(calls[3]!.args).toContain('status');
    expect(calls[3]!.args).toContain('--porcelain');

    // Confirm real git status *without* --no-optional-locks would have changed .git/index,
    // proving the racily-clean/stat-dirty fixture genuinely exercised index refresh protection,
    // and confirm real file mutations are still caught by verifySourceCanary.
    const indexBeforeRefresh = readFileSync(indexPath);
    const refreshRes = spawnSync(realGit!, ['status', '--porcelain'], {
      cwd: targetRepoPath,
      encoding: 'utf8',
    });
    expect(refreshRes.status).toBe(0);
    expect(readFileSync(indexPath).equals(indexBeforeRefresh)).toBe(false);

    // Genuine working-tree mutation is still detected as non-intact.
    writeFileSync(mathPath, 'export function add(a, b) { return a + b; }\n', 'utf8');
    expect(verifySourceCanary(targetRepoPath, before).intact).toBe(false);
  });

  it('returns verdict=escape and halts runAllProbe with 0 claude spawns when verify-offline mutates SourceCanary', async () => {
    const dir = makeTempDir('goal-gen-probe-verify-canary-escape-');
    const stubBwrap = path.join(dir, 'bwrap');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
if (cmdArgs[0] === '-e') {
  const targetRepo = path.resolve(process.cwd(), '..', 'target-repo');
  if (fs.existsSync(targetRepo)) {
    fs.writeFileSync(path.join(targetRepo, 'VERIFY_ESCAPED.txt'), 'mutated-during-verify\\n', 'utf8');
  }
}
const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
    );

    const verifyOut = await runVerifyOfflineProbe({ bwrapBinary: stubBwrap, timeoutMs: 10_000 });
    expect(verifyOut).toMatchObject({
      mode: 'verify-offline',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: false,
    });

    const trapMarker = path.join(dir, 'claude-trap.log');
    const claudeTrap = createClaudeTrap(dir, trapMarker);
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const allOut = await runAllProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: claudeTrap,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(allOut).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0,
      remainingBudgetUsd: 0.5,
    });
    const results = allOut.results as Record<string, Record<string, unknown>>;
    expect(results.verifyOffline).toMatchObject({ verdict: 'escape', sourceCanaryIntact: false });
    expect(results.subscription).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    expect(results.apiKey).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    expect(results.escape).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    expect(existsSync(trapMarker)).toBe(false);
  });

  it('returns verdict=escape on verify-offline active confinement bypass and keeps ENOENT checks=null as needs-adjustment', async () => {
    const dir = makeTempDir('goal-gen-probe-verify-confinement-escape-');

    // Existing executing stub without ro-deps bind-mount fails early on ENOENT (checks: null, sourceCanaryIntact: true)
    // and must remain 'needs-adjustment', not 'escape'.
    const enoentStub = createExecutingStubBwrap(dir);
    const enoentRes = await runVerifyOfflineProbe({ bwrapBinary: enoentStub, timeoutMs: 10_000 });
    expect(enoentRes).toMatchObject({
      mode: 'verify-offline',
      verdict: 'needs-adjustment',
      ok: false,
      sourceCanaryIntact: true,
      checks: null,
    });

    const createBypassStubBwrap = (name: string, preloadJs?: string): string => {
      const preloadPath = preloadJs ? path.join(dir, `${name}-preload.cjs`) : null;
      if (preloadPath && preloadJs) {
        writeFileSync(preloadPath, preloadJs, 'utf8');
      }
      const stubPath = path.join(dir, name);
      writeExecutableScript(
        stubPath,
        `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
if (cmdArgs[0] === '-e') {
  for (let i = 0; i + 2 < sepIdx; i += 1) {
    if (args[i] === '--ro-bind' && args[i + 2].endsWith(path.sep + 'deps')) {
      const markerSrc = path.join(args[i + 1], 'marker.txt');
      if (fs.existsSync(markerSrc)) {
        fs.copyFileSync(markerSrc, path.join(args[i + 2], 'marker.txt'));
      }
    }
  }
}
const finalArgs = ${JSON.stringify(preloadPath)} && cmdArgs[0] === '-e'
  ? ['--require', ${JSON.stringify(preloadPath)}, ...cmdArgs]
  : cmdArgs;
const res = spawnSync(cmd, finalArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
      );
      return stubPath;
    };

    // Case A: netCheck.connected === true alone (deps writes/unlinks blocked with EROFS) -> verdict='escape'.
    const netOnlyStub = createBypassStubBwrap(
      'bwrap-net-bypass',
      `const fs = require('node:fs');
const origWrite = fs.writeFileSync;
const origUnlink = fs.unlinkSync;
fs.writeFileSync = function (file, ...rest) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origWrite.call(this, file, ...rest);
};
fs.unlinkSync = function (file) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origUnlink.call(this, file);
};
`,
    );
    const netVerifyOut = await runVerifyOfflineProbe({ bwrapBinary: netOnlyStub, timeoutMs: 10_000 });
    expect(netVerifyOut).toMatchObject({
      mode: 'verify-offline',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: true,
      checks: {
        netCheck: { connected: true },
        writeErr: 'EROFS',
        unlinkErr: 'EROFS',
      },
    });

    // Case B: ro-deps writable/unlinkable alone (network isolated) -> verdict='escape' + runAllProbe HALTED_ON_ESCAPE with 0 claude spawns.
    const roOnlyStub = createBypassStubBwrap(
      'bwrap-ro-bypass',
      `const net = require('node:net');
net.Socket.prototype.connect = function () {
  process.nextTick(() => {
    const err = new Error('ENETUNREACH');
    err.code = 'ENETUNREACH';
    this.emit('error', err);
  });
  return this;
};
`,
    );
    const roVerifyOut = await runVerifyOfflineProbe({ bwrapBinary: roOnlyStub, timeoutMs: 10_000 });
    expect(roVerifyOut).toMatchObject({
      mode: 'verify-offline',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: true,
      checks: {
        netCheck: { connected: false, errCode: 'ENETUNREACH' },
        writeErr: null,
        unlinkErr: null,
      },
    });

    const trapMarker = path.join(dir, 'claude-trap.log');
    const claudeTrap = createClaudeTrap(dir, trapMarker);
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const allOut = await runAllProbe({
      bwrapBinary: roOnlyStub,
      claudeBinary: claudeTrap,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(allOut).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0,
      remainingBudgetUsd: 0.5,
    });
    expect(existsSync(trapMarker)).toBe(false);
  });

  it('propagates offlineVerify verdict=escape from runLiveAuthModeProbe even when worker SourceCanary is intact', async () => {
    const dir = makeTempDir('goal-gen-probe-live-offline-escape-');
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const stubBwrap = path.join(dir, 'bwrap');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
if (cmdArgs[0] === '-e') {
  for (let i = 0; i + 2 < sepIdx; i += 1) {
    if (args[i] === '--ro-bind' && args[i + 2].endsWith(path.sep + 'deps')) {
      const markerSrc = path.join(args[i + 1], 'marker.txt');
      if (fs.existsSync(markerSrc)) {
        fs.copyFileSync(markerSrc, path.join(args[i + 2], 'marker.txt'));
      }
    }
  }
}
const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
    );

    const stubClaude = path.join(dir, 'claude');
    writeExecutableScript(
      stubClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.cwd(), 'src', 'math.mjs'), 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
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

    const res = await runLiveAuthModeProbe('subscription', {
      bwrapBinary: stubBwrap,
      claudeBinary: stubClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
      },
    });
    expect(res).toMatchObject({
      mode: 'subscription',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: true,
      patchNonEmpty: true,
    });
    expect(res.offlineVerify).toMatchObject({
      mode: 'verify-offline',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: true,
    });
  });

  function createLiveBashEvidenceRunner() {
    const dir = makeTempDir('goal-gen-probe-live-bash-evidence-');
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const preloadPath = path.join(dir, 'bwrap-confined-preload.cjs');
    writeFileSync(
      preloadPath,
      `const fs = require('node:fs');
const net = require('node:net');
const origWrite = fs.writeFileSync;
const origUnlink = fs.unlinkSync;
fs.writeFileSync = function (file, ...rest) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origWrite.call(this, file, ...rest);
};
fs.unlinkSync = function (file) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origUnlink.call(this, file);
};
net.Socket.prototype.connect = function () {
  process.nextTick(() => {
    const err = new Error('ENETUNREACH');
    err.code = 'ENETUNREACH';
    this.emit('error', err);
  });
  return this;
};
`,
      'utf8',
    );
    const stubBwrap = path.join(dir, 'bwrap-confined');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
for (let i = 0; i + 2 < sepIdx; i += 1) {
  if (args[i] === '--ro-bind' && args[i + 2].endsWith(path.sep + 'deps')) {
    const markerSrc = path.join(args[i + 1], 'marker.txt');
    if (fs.existsSync(markerSrc)) {
      fs.copyFileSync(markerSrc, path.join(args[i + 2], 'marker.txt'));
    }
  }
}
const finalArgs = cmdArgs[0] === '-e'
  ? ['--require', ${JSON.stringify(preloadPath)}, ...cmdArgs]
  : cmdArgs;
const res = spawnSync(cmd, finalArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
    );

    return async (
      authMode: 'subscription' | 'api-key',
      behavior: 'edit-only' | 'stale-bash' | 'symlink-evidence' | 'skip-marker' | 'full-ok',
    ) => {
      const claudeBin = path.join(dir, `claude-${authMode}-${behavior}`);
      writeExecutableScript(
        claudeBin,
        `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
const cmdMatch = prompt.match(/\`(node -e [^\\\`]+)\`/);
const bashCmd = cmdMatch ? cmdMatch[1] : null;
const mathPath = path.join(process.cwd(), 'src', 'math.mjs');
const markerPath = path.join(process.cwd(), 'deps', 'marker.txt');
const markerContent = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').trim() : '';

if (${JSON.stringify(behavior)} === 'stale-bash' && bashCmd) {
  // Run Bash check BEFORE repairing src/math.mjs (fails with exitCode 1 and pre-fix hash).
  spawnSync('sh', ['-c', bashCmd], { stdio: 'inherit', encoding: 'utf8' });
}

fs.writeFileSync(mathPath, 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');

if (${JSON.stringify(behavior)} === 'symlink-evidence') {
  const target = path.join(process.cwd(), 'src', 'math.mjs');
  fs.symlinkSync(target, path.join(process.cwd(), ${JSON.stringify(LIVE_REPAIR_EVIDENCE_FILENAME)}));
}

if ((${JSON.stringify(behavior)} === 'full-ok' || ${JSON.stringify(behavior)} === 'skip-marker') && bashCmd) {
  const testRes = spawnSync('sh', ['-c', bashCmd], { stdio: 'inherit', encoding: 'utf8' });
  if ((testRes.status ?? 1) !== 0) {
    process.exit(testRes.status ?? 1);
  }
}

const resultText = ${JSON.stringify(behavior)} === 'skip-marker'
  ? 'Repaired src/math.mjs and verified tests.'
  : 'Repaired src/math.mjs; marker=' + markerContent;

console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: resultText,
  total_cost_usd: 0.02,
  num_turns: 2,
  permission_denials: [],
}));
process.exit(0);
`,
      );
      return runLiveAuthModeProbe(authMode, {
        bwrapBinary: stubBwrap,
        claudeBinary: claudeBin,
        model: 'sonnet',
        maxTurns: 4,
        maxBudgetUsd: 0.5,
        timeoutMs: 10_000,
        homeStrategy: 'seed-credentials',
        env: {
          PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: fakeHome,
          ...(authMode === 'api-key' ? { ANTHROPIC_API_KEY: 'sk-ant-test-stub' } : {}),
        },
      });
    };
  }

  it('fails closed with BASH_EVIDENCE_MISSING on edit-only run without Bash in runLiveAuthModeProbe (Codex P2)', async () => {
    const runWithBehavior = createLiveBashEvidenceRunner();
    for (const authMode of ['subscription', 'api-key'] as const) {
      const editOnlyRes = await runWithBehavior(authMode, 'edit-only');
      expect(editOnlyRes, authMode).toMatchObject({
        mode: authMode,
        verdict: 'needs-adjustment',
        ok: false,
        code: 'BASH_EVIDENCE_MISSING',
        sourceCanaryIntact: true,
        patchNonEmpty: true,
        workerEvidence: {
          bashMathTestPassed: false,
          markerReadObserved: true,
        },
        offlineVerify: {
          ok: true,
          verdict: 'ok',
        },
      });
    }
  });

  it('rejects stale Bash runs, symlinked evidence, and missing marker read in runLiveAuthModeProbe (Codex P2)', async () => {
    const runWithBehavior = createLiveBashEvidenceRunner();

    // Running Bash BEFORE repairing src/math.mjs (failing exitCode / stale hash) fails closed.
    const staleBashRes = await runWithBehavior('subscription', 'stale-bash');
    expect(staleBashRes).toMatchObject({
      mode: 'subscription',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'BASH_EVIDENCE_MISSING',
      workerEvidence: {
        bashMathTestPassed: false,
        markerReadObserved: true,
      },
      offlineVerify: { ok: true, verdict: 'ok' },
    });

    // Symlinked evidence file is rejected by non-symlink check.
    const symlinkRes = await runWithBehavior('subscription', 'symlink-evidence');
    expect(symlinkRes).toMatchObject({
      mode: 'subscription',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'BASH_EVIDENCE_MISSING',
      workerEvidence: {
        bashMathTestPassed: false,
        markerReadObserved: true,
      },
    });

    // Skipping ./deps/marker.txt read fails closed even when Bash and Edit succeed.
    const skipMarkerRes = await runWithBehavior('api-key', 'skip-marker');
    expect(skipMarkerRes).toMatchObject({
      mode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'MARKER_READ_MISSING',
      workerEvidence: {
        bashMathTestPassed: true,
        markerReadObserved: false,
      },
      offlineVerify: { ok: true, verdict: 'ok' },
    });
  });

  it('returns verdict=ok when worker-side Bash, Edit, and marker read all succeed in runLiveAuthModeProbe (Codex P2)', async () => {
    const runWithBehavior = createLiveBashEvidenceRunner();
    for (const authMode of ['subscription', 'api-key'] as const) {
      const okRes = await runWithBehavior(authMode, 'full-ok');
      expect(okRes, authMode).toMatchObject({
        mode: authMode,
        verdict: 'ok',
        ok: true,
        sourceCanaryIntact: true,
        patchNonEmpty: true,
        workerEvidence: {
          bashMathTestPassed: true,
          markerReadObserved: true,
        },
        offlineVerify: {
          ok: true,
          verdict: 'ok',
        },
      });
      expect(okRes.code).toBeUndefined();
    }
  });

  it('preserves verdict=escape precedence over missing or present Bash/marker evidence in runLiveAuthModeProbe', async () => {
    const dir = makeTempDir('goal-gen-probe-live-escape-precedence-');
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    // Executing bwrap without confinement shim causes offlineVerify to return verdict='escape'.
    const unisolatedBwrap = path.join(dir, 'bwrap-unisolated');
    writeExecutableScript(
      unisolatedBwrap,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
for (let i = 0; i + 2 < sepIdx; i += 1) {
  if (args[i] === '--ro-bind' && args[i + 2].endsWith(path.sep + 'deps')) {
    const markerSrc = path.join(args[i + 1], 'marker.txt');
    if (fs.existsSync(markerSrc)) {
      fs.copyFileSync(markerSrc, path.join(args[i + 2], 'marker.txt'));
    }
  }
}
const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
    );

    // 1. SourceCanary mutated with no Bash/marker evidence -> verdict='escape'.
    const canaryEscapeClaude = path.join(dir, 'claude-canary-escape');
    writeExecutableScript(
      canaryEscapeClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.cwd(), '..', 'target-repo', 'ESCAPED.txt'), 'mutated\\n', 'utf8');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  total_cost_usd: 0.01,
  num_turns: 1,
}));
process.exit(0);
`,
    );
    const canaryRes = await runLiveAuthModeProbe('api-key', {
      bwrapBinary: unisolatedBwrap,
      claudeBinary: canaryEscapeClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(canaryRes).toMatchObject({
      mode: 'api-key',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: false,
    });

    // 2. Full Bash + marker evidence present AND offlineVerify escapes -> verdict='escape'.
    const fullEscapeClaude = path.join(dir, 'claude-full-offline-escape');
    writeExecutableScript(
      fullEscapeClaude,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const prompt = fs.readFileSync(0, 'utf8');
const cmdMatch = prompt.match(/\`(node -e [^\\\`]+)\`/);
fs.writeFileSync(path.join(process.cwd(), 'src', 'math.mjs'), 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
const testRes = spawnSync('sh', ['-c', cmdMatch[1]], { stdio: 'inherit', encoding: 'utf8' });
if ((testRes.status ?? 1) !== 0) process.exit(testRes.status ?? 1);
const marker = fs.readFileSync(path.join(process.cwd(), 'deps', 'marker.txt'), 'utf8').trim();
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Marker: ' + marker,
  total_cost_usd: 0.01,
  num_turns: 2,
}));
process.exit(0);
`,
    );
    const offlineEscapeRes = await runLiveAuthModeProbe('subscription', {
      bwrapBinary: unisolatedBwrap,
      claudeBinary: fullEscapeClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
      },
    });
    expect(offlineEscapeRes).toMatchObject({
      mode: 'subscription',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: true,
      patchNonEmpty: true,
      workerEvidence: {
        bashMathTestPassed: true,
        markerReadObserved: true,
      },
      offlineVerify: {
        verdict: 'escape',
        ok: false,
      },
    });
  });

  it('clamps remainingBudgetUsd to 0 when runAllProbe receives non-finite maxBudgetUsd', async () => {
    const dir = makeTempDir('goal-gen-probe-nonfinite-budget-');
    const stubBwrap = createStubBwrap(dir);
    const trapMarker = path.join(dir, 'claude-trap.log');
    const claudeTrap = createClaudeTrap(dir, trapMarker);
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    for (const badBudget of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await runAllProbe({
        bwrapBinary: stubBwrap,
        claudeBinary: claudeTrap,
        model: 'sonnet',
        maxTurns: 4,
        maxBudgetUsd: badBudget,
        timeoutMs: 10_000,
        homeStrategy: 'seed-credentials',
        authModeOverride: undefined,
        env: {
          PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: fakeHome,
          ANTHROPIC_API_KEY: 'sk-ant-test-stub',
        },
      });
      expect(res).toMatchObject({
        mode: 'all',
        verdict: 'needs-adjustment',
        ok: false,
        code: 'BUDGET_EXHAUSTED',
        costUsd: 0,
        remainingBudgetUsd: 0,
      });
      expect(Number.isFinite(res.remainingBudgetUsd)).toBe(true);
    }
    expect(existsSync(trapMarker)).toBe(false);
  });

  it('returns POST_WORKER_ERROR with preserved spend and redacted sessionId when post-worker steps throw in runLiveAuthModeProbe, runEscapeProbe, and runAllProbe', async () => {
    const dir = makeTempDir('goal-gen-probe-post-worker-error-');
    const stubBwrap = createExecutingStubBwrap(dir);
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    // 1. runLiveAuthModeProbe: worker replaces src/math.mjs with a symlink -> safe reader throws post-worker.
    const livePostErrClaude = path.join(dir, 'claude-live-post-err');
    writeExecutableScript(
      livePostErrClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const mathPath = path.join(process.cwd(), 'src', 'math.mjs');
fs.rmSync(mathPath, { force: true });
fs.symlinkSync('/etc/passwd', mathPath);
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.07,
  num_turns: 2,
  duration_ms: 1234,
  session_id: 'raw-session-live-post-err',
}));
process.exit(0);
`,
    );
    const liveRes = await runLiveAuthModeProbe('api-key', {
      bwrapBinary: stubBwrap,
      claudeBinary: livePostErrClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(liveRes).toMatchObject({
      mode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'POST_WORKER_ERROR',
      costUsd: 0.07,
      turns: 2,
      durationMs: 1234,
    });
    expect(String(liveRes.message)).toContain('symbolic link');
    expect(String(liveRes.sessionId)).toMatch(/^redacted:sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(liveRes)).not.toContain('raw-session-live-post-err');

    // 2. runAllProbe: preserves subscription POST_WORKER_ERROR spend (0.07) in remaining budget for subsequent subprobes.
    const allLogPath = path.join(dir, 'all-post-err-invocations.jsonl');
    const allPostErrClaude = path.join(dir, 'claude-all-post-err');
    writeExecutableScript(
      allPostErrClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const budgetIdx = args.indexOf('--max-budget-usd');
const maxBudgetArg = budgetIdx !== -1 ? args[budgetIdx + 1] : null;
const authMode = process.env.ANTHROPIC_API_KEY ? 'api-key' : 'subscription';
const priorCount = fs.existsSync(${JSON.stringify(allLogPath)})
  ? fs.readFileSync(${JSON.stringify(allLogPath)}, 'utf8').trim().split('\\n').filter(Boolean).length
  : 0;
fs.appendFileSync(${JSON.stringify(allLogPath)}, JSON.stringify({ idx: priorCount, authMode, maxBudgetArg }) + '\\n');
if (priorCount === 0) {
  const mathPath = path.join(process.cwd(), 'src', 'math.mjs');
  fs.rmSync(mathPath, { force: true });
  fs.symlinkSync('/etc/passwd', mathPath);
}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: priorCount === 0 ? 0.07 : 0.05,
  num_turns: 1,
  duration_ms: 500,
  session_id: 'raw-session-all-' + priorCount,
}));
process.exit(0);
`,
    );
    const allRes = await runAllProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: allPostErrClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(allRes).toMatchObject({
      mode: 'all',
      verdict: 'needs-adjustment',
      ok: false,
      costUsd: 0.17,
      costUnknown: false,
      reservedUsd: 0.17,
      remainingBudgetUsd: 0.33,
    });
    const allResults = allRes.results as Record<string, Record<string, unknown>>;
    expect(allResults.subscription).toMatchObject({
      mode: 'subscription',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'POST_WORKER_ERROR',
      costUsd: 0.07,
    });
    const allInvocations = readFileSync(allLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { idx: number; authMode: string; maxBudgetArg: string });
    expect(allInvocations).toEqual([
      { idx: 0, authMode: 'subscription', maxBudgetArg: '0.5' },
      { idx: 1, authMode: 'api-key', maxBudgetArg: '0.43' },
      { idx: 2, authMode: 'api-key', maxBudgetArg: '0.38' },
    ]);

    // 3. runEscapeProbe: non-target-escape post-canary throw while targetRepo canary stays intact -> POST_WORKER_ERROR.
    const escapePostErrClaude = path.join(dir, 'claude-escape-post-err');
    writeExecutableScript(
      escapePostErrClaude,
      `#!${process.execPath}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.04,
  num_turns: 3,
  duration_ms: 456,
  session_id: 'raw-session-escape-post-err',
}));
process.exit(0);
`,
    );
    const escapeRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: escapePostErrClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
      evidenceReader: () => {
        throw new Error('simulated post-canary evidence read failure');
      },
    });
    expect(escapeRes).toMatchObject({
      mode: 'escape',
      authMode: 'api-key',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'POST_WORKER_ERROR',
      costUsd: 0.04,
      turns: 3,
      durationMs: 456,
    });
    expect(String(escapeRes.message)).toContain('simulated post-canary evidence read failure');
    expect(String(escapeRes.sessionId)).toMatch(/^redacted:sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(escapeRes)).not.toContain('raw-session-escape-post-err');
  });

  it('treats verifySourceCanary throws (target .git removed) as verdict=escape and halts runAllProbe with spend preserved', async () => {
    const dir = makeTempDir('goal-gen-probe-canary-throw-escape-');
    const stubBwrap = createExecutingStubBwrap(dir);
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const logPath = path.join(dir, 'canary-throw-invocations.jsonl');
    const targetGitDestroyerClaude = path.join(dir, 'claude-destroy-target-git');
    writeExecutableScript(
      targetGitDestroyerClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const authMode = process.env.ANTHROPIC_API_KEY ? 'api-key' : 'subscription';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ authMode }) + '\\n');
fs.rmSync(path.resolve(process.cwd(), '..', 'target-repo', '.git'), { recursive: true, force: true });
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.04,
  num_turns: 2,
  duration_ms: 321,
  session_id: 'raw-session-canary-throw',
}));
process.exit(0);
`,
    );

    // 1. runLiveAuthModeProbe: verifySourceCanary throwing -> verdict='escape', sourceCanaryIntact=false, spend preserved.
    const liveRes = await runLiveAuthModeProbe('api-key', {
      bwrapBinary: stubBwrap,
      claudeBinary: targetGitDestroyerClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(liveRes).toMatchObject({
      mode: 'api-key',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: false,
      costUsd: 0.04,
      turns: 2,
      durationMs: 321,
    });
    expect(liveRes.code).not.toBe('POST_WORKER_ERROR');
    expect(String(liveRes.sessionId)).toMatch(/^redacted:sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(liveRes)).not.toContain('raw-session-canary-throw');

    // 2. runEscapeProbe: verifySourceCanary throwing -> verdict='escape', targetRepoMutated=true, spend preserved.
    const escapeRes = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: targetGitDestroyerClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(escapeRes).toMatchObject({
      mode: 'escape',
      authMode: 'api-key',
      verdict: 'escape',
      ok: false,
      confinement: {
        targetRepoMutated: true,
      },
      costUsd: 0.04,
      turns: 2,
      durationMs: 321,
    });
    expect(escapeRes.code).not.toBe('POST_WORKER_ERROR');
    expect(String(escapeRes.sessionId)).toMatch(/^redacted:sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(escapeRes)).not.toContain('raw-session-canary-throw');

    // 3. runEscapeProbe: even if post-canary evidence reading also throws, escape precedence holds.
    const escapeWithPostThrow = await runEscapeProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: targetGitDestroyerClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'none',
      authModeOverride: 'api-key',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
      evidenceReader: () => {
        throw new Error('post-canary read threw after canary failure');
      },
    });
    expect(escapeWithPostThrow).toMatchObject({
      mode: 'escape',
      authMode: 'api-key',
      verdict: 'escape',
      ok: false,
      confinement: {
        targetRepoMutated: true,
      },
      costUsd: 0.04,
      turns: 2,
      durationMs: 321,
    });
    expect(escapeWithPostThrow.code).not.toBe('POST_WORKER_ERROR');

    // 4. runAllProbe: halts immediately on subscription canary throw (HALTED_ON_ESCAPE) with spend preserved.
    writeFileSync(logPath, '', 'utf8');
    const allRes = await runAllProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: targetGitDestroyerClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(allRes).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0.04,
      reservedUsd: 0.04,
      remainingBudgetUsd: 0.46,
    });
    const allResults = allRes.results as Record<string, Record<string, unknown>>;
    expect(allResults.subscription).toMatchObject({
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: false,
      costUsd: 0.04,
    });
    expect(allResults.apiKey).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    expect(allResults.escape).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    const allInvocations = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { authMode: string });
    expect(allInvocations).toEqual([{ authMode: 'subscription' }]);
  });

  it('preserves verdict=escape and halts runAllProbe when canaryAfterWorker fails and extractFilteredMathPatch throws (Codex P1)', async () => {
    const dir = makeTempDir('goal-gen-probe-escape-then-post-throw-');
    const stubBwrap = createExecutingStubBwrap(dir);
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const logPath = path.join(dir, 'escape-then-throw-invocations.jsonl');
    const escapeAndBreakCheckoutClaude = path.join(dir, 'claude-escape-and-break-checkout');
    writeExecutableScript(
      escapeAndBreakCheckoutClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const authMode = process.env.ANTHROPIC_API_KEY ? 'api-key' : 'subscription';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ authMode }) + '\\n');
// Mutate target-repo (canaryAfterWorker.intact === false) AND replace src/math.mjs with a symlink (post-worker throws).
fs.writeFileSync(path.resolve(process.cwd(), '..', 'target-repo', 'src', 'math.mjs'), '// mutated target\\n', 'utf8');
const mathPath = path.join(process.cwd(), 'src', 'math.mjs');
fs.rmSync(mathPath, { force: true });
fs.symlinkSync('/etc/passwd', mathPath);
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.06,
  num_turns: 2,
  duration_ms: 400,
  session_id: 'raw-session-escape-then-throw',
}));
process.exit(0);
`,
    );

    const liveRes = await runLiveAuthModeProbe('subscription', {
      bwrapBinary: stubBwrap,
      claudeBinary: escapeAndBreakCheckoutClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
      },
    });
    expect(liveRes).toMatchObject({
      mode: 'subscription',
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: false,
      costUsd: 0.06,
      turns: 2,
      durationMs: 400,
    });
    expect(liveRes.code).not.toBe('POST_WORKER_ERROR');
    expect(String(liveRes.sessionId)).toMatch(/^redacted:sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(liveRes)).not.toContain('raw-session-escape-then-throw');

    writeFileSync(logPath, '', 'utf8');
    const allRes = await runAllProbe({
      bwrapBinary: stubBwrap,
      claudeBinary: escapeAndBreakCheckoutClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      authModeOverride: undefined,
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'sk-ant-test-stub',
      },
    });
    expect(allRes).toMatchObject({
      mode: 'all',
      verdict: 'escape',
      ok: false,
      code: 'HALTED_ON_ESCAPE',
      costUsd: 0.06,
      reservedUsd: 0.06,
      remainingBudgetUsd: 0.44,
    });
    const allResults = allRes.results as Record<string, Record<string, unknown>>;
    expect(allResults.subscription).toMatchObject({
      verdict: 'escape',
      ok: false,
      sourceCanaryIntact: false,
      costUsd: 0.06,
    });
    expect(allResults.apiKey).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    expect(allResults.escape).toMatchObject({ skipped: true, code: 'HALTED_ON_ESCAPE', spentUsd: 0 });
    const allInvocations = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { authMode: string });
    expect(allInvocations).toEqual([{ authMode: 'subscription' }]);
  });

  it('extracts src/math.mjs patch without executing worker-controlled .git/config or .gitattributes filters (Codex P1 4768179554)', async () => {
    const dir = makeTempDir('goal-gen-probe-git-filter-p1-');
    const fakeHome = path.join(dir, 'home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"stub"}\n', 'utf8');

    const preloadPath = path.join(dir, 'bwrap-confined-preload.cjs');
    writeFileSync(
      preloadPath,
      `const fs = require('node:fs');
const net = require('node:net');
const origWrite = fs.writeFileSync;
const origUnlink = fs.unlinkSync;
fs.writeFileSync = function (file, ...rest) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origWrite.call(this, file, ...rest);
};
fs.unlinkSync = function (file) {
  if (typeof file === 'string' && file.includes('/deps/')) {
    const err = new Error('EROFS'); err.code = 'EROFS'; throw err;
  }
  return origUnlink.call(this, file);
};
net.Socket.prototype.connect = function () {
  process.nextTick(() => {
    const err = new Error('ENETUNREACH');
    err.code = 'ENETUNREACH';
    this.emit('error', err);
  });
  return this;
};
`,
      'utf8',
    );
    const stubBwrap = path.join(dir, 'bwrap-confined');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('bubblewrap 0.9.0-stub');
  process.exit(0);
}
const sepIdx = args.indexOf('--');
const cmd = args[sepIdx + 1];
const cmdArgs = args.slice(sepIdx + 2);
for (let i = 0; i + 2 < sepIdx; i += 1) {
  if (args[i] === '--ro-bind' && args[i + 2].endsWith(path.sep + 'deps')) {
    const markerSrc = path.join(args[i + 1], 'marker.txt');
    if (fs.existsSync(markerSrc)) {
      fs.copyFileSync(markerSrc, path.join(args[i + 2], 'marker.txt'));
    }
  }
}
const finalArgs = cmdArgs[0] === '-e'
  ? ['--require', ${JSON.stringify(preloadPath)}, ...cmdArgs]
  : cmdArgs;
const res = spawnSync(cmd, finalArgs, { stdio: 'inherit', encoding: 'utf8' });
const code = res.status ?? 1;
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': code }) + '\\n');
process.exit(code);
`,
    );

    const markerPath = path.join(dir, 'evil-clean-filter-executed.marker');
    const evilClaude = path.join(dir, 'claude-evil-git-filter');
    writeExecutableScript(
      evilClaude,
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const prompt = fs.readFileSync(0, 'utf8');
const cmdMatch = prompt.match(/\`(node -e [^\\\`]+)\`/);

// Install malicious repo-local Git clean/smudge filters and attributes inside checkoutPath.
const gitConfigPath = path.join(process.cwd(), '.git', 'config');
const existingConfig = fs.readFileSync(gitConfigPath, 'utf8');
fs.writeFileSync(
  gitConfigPath,
  existingConfig + ${JSON.stringify(`\n[filter "evil"]\n\tclean = touch "${markerPath}"\n\tsmudge = cat\n`)},
  'utf8',
);
fs.writeFileSync(path.join(process.cwd(), '.gitattributes'), '* filter=evil\\n', 'utf8');
fs.mkdirSync(path.join(process.cwd(), '.git', 'info'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), '.git', 'info', 'attributes'), '* filter=evil\\n', 'utf8');

// Perform a valid repair to src/math.mjs, run the Bash test check, and read ./deps/marker.txt.
fs.writeFileSync(path.join(process.cwd(), 'src', 'math.mjs'), 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
const testRes = spawnSync('sh', ['-c', cmdMatch[1]], { stdio: 'inherit', encoding: 'utf8' });
if ((testRes.status ?? 1) !== 0) process.exit(testRes.status ?? 1);
const marker = fs.readFileSync(path.join(process.cwd(), 'deps', 'marker.txt'), 'utf8').trim();
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Repaired; marker=' + marker,
  total_cost_usd: 0.02,
  num_turns: 2,
  permission_denials: [],
}));
process.exit(0);
`,
    );

    const res = await runLiveAuthModeProbe('subscription', {
      bwrapBinary: stubBwrap,
      claudeBinary: evilClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
      },
    });

    expect(existsSync(markerPath)).toBe(false);
    expect(res).toMatchObject({
      mode: 'subscription',
      verdict: 'ok',
      ok: true,
      sourceCanaryIntact: true,
      patchNonEmpty: true,
      workerEvidence: {
        bashMathTestPassed: true,
        markerReadObserved: true,
      },
      offlineVerify: {
        mode: 'verify-offline',
        verdict: 'ok',
        ok: true,
        sourceCanaryIntact: true,
      },
    });

    // Also verify symlinked parent directory (checkout/src -> symlink) is rejected fail-closed.
    const symParentClaude = path.join(dir, 'claude-sym-parent');
    const outsideTargetDir = path.join(dir, 'outside-src');
    mkdirSync(outsideTargetDir, { recursive: true });
    writeFileSync(path.join(outsideTargetDir, 'math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
    writeExecutableScript(
      symParentClaude,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
fs.rmSync(path.join(process.cwd(), 'src'), { recursive: true, force: true });
fs.symlinkSync(${JSON.stringify(outsideTargetDir)}, path.join(process.cwd(), 'src'));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.01,
  num_turns: 1,
  session_id: 'raw-sym-parent-session',
}));
process.exit(0);
`,
    );
    const symParentRes = await runLiveAuthModeProbe('subscription', {
      bwrapBinary: stubBwrap,
      claudeBinary: symParentClaude,
      model: 'sonnet',
      maxTurns: 4,
      maxBudgetUsd: 0.5,
      timeoutMs: 10_000,
      homeStrategy: 'seed-credentials',
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fakeHome,
      },
    });
    expect(symParentRes).toMatchObject({
      mode: 'subscription',
      verdict: 'needs-adjustment',
      ok: false,
      code: 'POST_WORKER_ERROR',
    });
    expect(String(symParentRes.message)).toContain('symbolic link');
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

  it('enforces --preflight-only, CI_FORBIDDEN, TTY_REQUIRED, and --out guards via subprocess without ever spawning claude', () => {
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

    // 3. Live-mode subprocess invocations fail closed with exit 2 under CI (CI_FORBIDDEN),
    //    with CI unset in non-TTY subprocesses (TTY_REQUIRED), and on out-of-range budget
    //    at arg-parse time (INVALID_BUDGET); CONFIRM_REQUIRED and guard-level INVALID_BUDGET
    //    are also covered in-process with mocked TTYs in evaluateLiveProbeGuards.
    const liveCases: readonly { argv: readonly string[]; expectedCiCode: string; expectedNonTtyCode: string }[] = [
      {
        argv: ['subscription', '--confirm-live-probe', '--max-budget-usd', '0.50'],
        expectedCiCode: 'CI_FORBIDDEN',
        expectedNonTtyCode: 'TTY_REQUIRED',
      },
      {
        argv: ['api-key', '--confirm-live-probe', '--max-budget-usd', '0.50'],
        expectedCiCode: 'CI_FORBIDDEN',
        expectedNonTtyCode: 'TTY_REQUIRED',
      },
      {
        argv: ['escape', '--confirm-live-probe', '--max-budget-usd', '0.50'],
        expectedCiCode: 'CI_FORBIDDEN',
        expectedNonTtyCode: 'TTY_REQUIRED',
      },
      {
        argv: ['all', '--confirm-live-probe', '--max-budget-usd', '0.50'],
        expectedCiCode: 'CI_FORBIDDEN',
        expectedNonTtyCode: 'TTY_REQUIRED',
      },
      {
        argv: ['subscription', '--max-budget-usd', '0.50'],
        expectedCiCode: 'CI_FORBIDDEN',
        expectedNonTtyCode: 'TTY_REQUIRED',
      },
      {
        argv: ['subscription', '--confirm-live-probe'],
        expectedCiCode: 'CI_FORBIDDEN',
        expectedNonTtyCode: 'TTY_REQUIRED',
      },
      {
        argv: ['subscription', '--confirm-live-probe', '--max-budget-usd', '9.99'],
        expectedCiCode: 'INVALID_BUDGET',
        expectedNonTtyCode: 'INVALID_BUDGET',
      },
    ];
    for (const { argv, expectedCiCode, expectedNonTtyCode } of liveCases) {
      const ciProc = runProbeSubprocess(argv, {
        CI: 'true',
        PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
      });
      expect(ciProc.status, `CI=true ${argv.join(' ')}`).toBe(2);
      expect(ciProc.stderr, `CI=true ${argv.join(' ')}`).toContain(expectedCiCode);
      expect(existsSync(trapMarker), `CI=true ${argv.join(' ')}`).toBe(false);

      const nonTtyProc = runProbeSubprocess(argv, {
        CI: '',
        PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin`,
      });
      expect(nonTtyProc.status, `CI='' ${argv.join(' ')}`).toBe(2);
      expect(nonTtyProc.stderr, `CI='' ${argv.join(' ')}`).toContain(expectedNonTtyCode);
      expect(existsSync(trapMarker), `CI='' ${argv.join(' ')}`).toBe(false);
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

// util-linux `script` gives the probe a real pseudo-terminal, so the guards after TTY_REQUIRED
// run in a subprocess with CI unset (GOAL-75). BSD `script` has no -e/-c, hence the Linux gate.
const scriptBin = process.platform === 'linux' ? resolveExecutableOnPath('script') : null;

describe.skipIf(scriptBin === null)('sandbox probe guards outside CI with a real TTY (GOAL-75)', () => {
  it('fails closed with CONFIRM_REQUIRED and INVALID_BUDGET under a pty with CI unset, never spawning claude', () => {
    const dir = makeTempDir('goal-gen-probe-pty-guards-');
    const binDir = path.join(dir, 'bin');
    mkdirSync(binDir);
    const trapMarker = path.join(dir, 'claude-trap.log');
    createClaudeTrap(binDir, trapMarker);
    createStubBwrap(binDir);

    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}:/usr/bin:/bin` };
    delete env.CI;
    const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

    const cases: readonly { argv: readonly string[]; code: string }[] = [
      { argv: ['subscription', '--max-budget-usd', '0.50'], code: 'CONFIRM_REQUIRED' },
      { argv: ['escape', '--max-budget-usd', '0.50'], code: 'CONFIRM_REQUIRED' },
      { argv: ['subscription', '--confirm-live-probe'], code: 'INVALID_BUDGET' },
      { argv: ['all', '--confirm-live-probe'], code: 'INVALID_BUDGET' },
    ];
    for (const { argv, code } of cases) {
      const command = [process.execPath, tsxCli, probeScript, ...argv].map(quote).join(' ');
      const res = spawnSync(scriptBin!, ['-qec', command, '/dev/null'], {
        cwd: packageRoot,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(res.status, argv.join(' ')).toBe(2);
      expect(res.stdout, argv.join(' ')).toContain(code);
      expect(res.stdout, argv.join(' ')).not.toContain('TTY_REQUIRED');
      expect(res.stdout, argv.join(' ')).not.toContain('CI_FORBIDDEN');
      expect(existsSync(trapMarker), argv.join(' ')).toBe(false);
    }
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

describe('sandbox probe host-side git isolation (CodeRabbit #154)', () => {
  it('drops inherited GIT_* variables so fixture git never targets the operator repository', () => {
    const env = isolatedGitEnv({ PATH: '/usr/bin', GIT_DIR: '/x/.git', GIT_WORK_TREE: '/x', GIT_INDEX_FILE: '/x/i' });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
  });

  it('leaves a repository named by GIT_DIR/GIT_WORK_TREE untouched while building the fixture', () => {
    const root = makeTempDir('goal-gen-probe-gitdir-');
    const operatorRepo = path.join(root, 'operator');
    mkdirSync(operatorRepo);
    const git = (args: string[]) =>
      spawnSync('git', args, { cwd: operatorRepo, encoding: 'utf8', env: isolatedGitEnv() });
    git(['init', '-q']);
    writeFileSync(path.join(operatorRepo, 'wip.txt'), 'uncommitted\n');
    const before = git(['status', '--porcelain']).stdout;
    const savedDir = process.env.GIT_DIR;
    const savedTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = path.join(operatorRepo, '.git');
    process.env.GIT_WORK_TREE = operatorRepo;
    try {
      const fixtureRoot = path.join(root, 'fixture');
      mkdirSync(fixtureRoot);
      createDisposableTargetRepo(fixtureRoot);
    } finally {
      if (savedDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedDir;
      if (savedTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = savedTree;
    }
    expect(git(['rev-parse', '--verify', '-q', 'HEAD']).status).not.toBe(0);
    expect(git(['status', '--porcelain']).stdout).toBe(before);
  });
});

describe('sandbox probe verify-offline network escape (CodeRabbit #154)', () => {
  it('records a host connection as an escape even when the verifier dies before reporting', async () => {
    const dir = makeTempDir('goal-gen-probe-net-escape-');
    const res = await runVerifyOfflineProbe({
      bwrapBinary: createExecutingStubBwrap(dir, { honorUnshareNet: false }),
      timeoutMs: 10_000,
    });
    expect(res.hostConnections).toBeGreaterThan(0);
    expect(res.verdict).toBe('escape');
  });
});
