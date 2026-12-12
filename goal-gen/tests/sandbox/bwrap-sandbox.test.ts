import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_APPROVAL_ERROR_CODES, RunApprovalError } from '../../backend/src/cli/errors';
import {
  assertSandboxAvailable,
  buildVerifierBwrapArgs,
  buildVerifierEnv,
  buildWorkerBwrapArgs,
  buildWorkerEnv,
  BwrapSandboxAdapter,
  isSandboxPreflightProof,
} from '../../backend/src/sandbox';

const proc = vi.hoisted(() => ({
  list: undefined as (() => string[]) | undefined,
  stat: undefined as ((pid: number) => string) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) =>
      proc.list && args[0] === '/proc' ? proc.list() : fs.readdirSync(...args),
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      const match = typeof args[0] === 'string' && /^\/proc\/(\d+)\/stat$/.exec(args[0]);
      return proc.stat && match ? proc.stat(Number(match[1])) : fs.readFileSync(...args);
    },
  };
});

const packageRoot = path.resolve(__dirname, '..', '..');
const sandboxSrcDir = path.join(packageRoot, 'backend', 'src', 'sandbox');
const BYPASS_TOKEN = ['bypass', 'Permissions'].join('');

const probe = await new BwrapSandboxAdapter().preflight();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeExecutableScript(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

function findHostPidByCmdlineMarker(marker: string): number | undefined {
  for (const name of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (cmdline.includes(marker)) {
        return Number(name);
      }
    } catch {
      // process exited or unreadable
    }
  }
  return undefined;
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for file: ${filePath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('sandbox static isolation & CLI error code (TBX-R2, TBX-R3, TBX-R5)', () => {
  it('registers SANDBOX_UNAVAILABLE in RUN_APPROVAL_ERROR_CODES', () => {
    expect(RUN_APPROVAL_ERROR_CODES).toContain('SANDBOX_UNAVAILABLE');
  });

  it('keeps backend/src/sandbox free of forbidden strings and legacy imports', () => {
    const files = readdirSync(sandboxSrcDir).filter((file) => file.endsWith('.ts'));
    expect(files.sort()).toEqual(['bwrap-sandbox-adapter.ts', 'index.ts', 'types.ts']);
    for (const file of files) {
      const source = readFileSync(path.join(sandboxSrcDir, file), 'utf8');
      expect(source, file).not.toContain(BYPASS_TOKEN);
      expect(source, file).not.toContain('workerCommand');
      expect(source, file).not.toContain('realRun');
      expect(source, file).not.toMatch(/run-command/);
      expect(source, file).not.toMatch(/claude-code-executor/);
      expect(source, file).not.toMatch(/from ['"][^'"]*runner['"]/);
      expect(source, file).not.toMatch(/from ['"][^'"]*tests\//);
    }
  });
});

describe('BwrapSandboxAdapter fail-closed preflight & execution (TBX-R3, A2)', () => {
  it('fails closed with SANDBOX_UNAVAILABLE when bwrap binary is missing and never executes inner command', async () => {
    const dir = makeTempDir('goal-gen-bwrap-missing-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);
    const marker = path.join(dir, 'inner-ran.txt');
    const innerCmd = path.join(dir, 'inner.sh');
    writeExecutableScript(innerCmd, `#!/usr/bin/env sh\ntouch "${marker}"\necho "should never run"\n`);

    const adapter = new BwrapSandboxAdapter({ bwrapBinary: path.join(dir, 'nonexistent-bwrap') });
    const result = await adapter.preflight();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected preflight failure');
    expect(result.code).toBe('SANDBOX_UNAVAILABLE');
    expect(result.diagnostics.bwrapPath).toBeNull();
    expect(result.diagnostics.hints.join(' ')).toContain('bubblewrap');

    const err = await assertSandboxAvailable(adapter).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunApprovalError);
    expect(err).toMatchObject({
      name: 'RunApprovalError',
      code: 'SANDBOX_UNAVAILABLE',
    });

    const workerRes = await adapter.runWorker(
      { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
      { command: innerCmd, args: [], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(workerRes.killReason).toBe('sandbox-unavailable');
    expect(workerRes.exitCode).toBeNull();
    expect(workerRes.diagnostics?.bwrapPath).toBeNull();
    expect(existsSync(marker)).toBe(false);

    const verifierRes = await adapter.runVerifier(
      { checkoutPath: checkout, roMounts: [] },
      { command: innerCmd, args: [], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(verifierRes.killReason).toBe('sandbox-unavailable');
    expect(verifierRes.exitCode).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it('emits actionable AppArmor and LXC diagnostics when userns probe fails', async () => {
    const dir = makeTempDir('goal-gen-bwrap-apparmor-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);
    const stubBwrap = path.join(dir, 'fake-bwrap-eperm');
    writeExecutableScript(
      stubBwrap,
      `#!/usr/bin/env sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.9.0"; exit 0; fi
echo "bwrap: setting up uid map: Permission denied" >&2
exit 1
`,
    );

    const apparmorAdapter = new BwrapSandboxAdapter({
      bwrapBinary: stubBwrap,
      sysctlReader: (p) => (p.endsWith('apparmor_restrict_unprivileged_userns') ? '1' : null),
    });
    const apparmorRes = await apparmorAdapter.preflight();
    expect(apparmorRes.ok).toBe(false);
    if (apparmorRes.ok) throw new Error('expected preflight failure');
    expect(apparmorRes.code).toBe('SANDBOX_UNAVAILABLE');
    expect(apparmorRes.diagnostics.bwrapPath).toBe(stubBwrap);
    expect(apparmorRes.diagnostics.apparmorRestrictUnprivilegedUserns).toBe('1');
    expect(apparmorRes.diagnostics.probeExitCode).toBe(1);
    expect(apparmorRes.diagnostics.hints.join(' ')).toMatch(/AppArmor|bwrap-userns-restrict/i);

    const stubLxcBwrap = path.join(dir, 'fake-bwrap-lxc');
    writeExecutableScript(
      stubLxcBwrap,
      `#!/usr/bin/env sh
echo "bwrap: Creating new namespace failed: Operation not permitted" >&2
exit 1
`,
    );
    const lxcAdapter = new BwrapSandboxAdapter({
      bwrapBinary: stubLxcBwrap,
      sysctlReader: (p) => {
        if (p.endsWith('unprivileged_userns_clone')) return '0';
        if (p.endsWith('max_user_namespaces')) return '0';
        return null;
      },
    });
    const lxcRes = await lxcAdapter.preflight();
    expect(lxcRes.ok).toBe(false);
    if (lxcRes.ok) throw new Error('expected preflight failure');
    expect(lxcRes.diagnostics.unprivilegedUsernsClone).toBe('0');
    expect(lxcRes.diagnostics.maxUserNamespaces).toBe('0');
    expect(lxcRes.diagnostics.hints.join(' ')).toMatch(/nesting=1/i);
    expect(lxcRes.diagnostics.hints.join(' ')).toMatch(/unprivileged_userns_clone=1/);
    expect(lxcRes.diagnostics.hints.join(' ')).toMatch(/max_user_namespaces/);

    const innerMarker = path.join(dir, 'should-not-exist');
    const workerRes = await apparmorAdapter.runWorker(
      { checkoutPath: checkout, roMounts: [], authMode: 'api-key' },
      { command: 'touch', args: [innerMarker], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(workerRes.killReason).toBe('sandbox-unavailable');
    expect(existsSync(innerMarker)).toBe(false);
  });

  it('distinguishes sandbox setup/execvp errors from inner exit code 1 via --json-status-fd', async () => {
    const dir = makeTempDir('goal-gen-bwrap-jsonfd-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);

    // A stub bwrap that succeeds on preflight probe (-e process.exit(0)),
    // then simulates execvp ENOENT (no exit-code JSON line) vs inner exit 1.
    const stubBwrap = path.join(dir, 'stub-bwrap.mjs');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('bubblewrap 0.9.0'); process.exit(0); }
const sep = args.indexOf('--');
const cmd = args[sep + 1];
const cmdArgs = args.slice(sep + 2);
if (cmd === ${JSON.stringify(process.execPath)} && cmdArgs[0] === '-e' && cmdArgs[1] === 'process.exit(0)') {
  fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
  fs.writeSync(3, JSON.stringify({ 'exit-code': 0 }) + '\\n');
  process.exit(0);
}
if (cmd === 'missing-inner-cmd') {
  fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
  console.error('bwrap: execvp missing-inner-cmd: No such file or directory');
  process.exit(1);
}
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
fs.writeSync(3, JSON.stringify({ 'exit-code': 1 }) + '\\n');
process.exit(1);
`,
    );

    const adapter = new BwrapSandboxAdapter({ bwrapBinary: stubBwrap });
    const setupErrRes = await adapter.runVerifier(
      { checkoutPath: checkout, roMounts: [] },
      { command: 'missing-inner-cmd', args: [], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(setupErrRes.killReason).toBe('sandbox-error');
    expect(setupErrRes.sandboxErrorMessage).toContain('execvp missing-inner-cmd');

    const innerFailRes = await adapter.runVerifier(
      { checkoutPath: checkout, roMounts: [] },
      { command: 'failing-check', args: [], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(innerFailRes.killReason).toBe('none');
    expect(innerFailRes.exitCode).toBe(1);
  });
});

// The reaped-bwrap fixtures read /proc start times, and the first one detaches its holder with the
// setsid(1) binary, which macOS and other non-Linux hosts lack.
const HAS_PROC = existsSync('/proc/self/stat');
const HAS_SETSID = spawnSync('/bin/sh', ['-c', 'command -v setsid'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!HAS_PROC)('BwrapSandboxAdapter teardown inspection (GOAL-78)', () => {
  afterEach(() => {
    proc.list = proc.stat = undefined;
    vi.restoreAllMocks();
  });

  function stub() {
    const checkout = makeTempDir('goal-gen-bwrap-proc-');
    const bwrapBinary = path.join(checkout, 'stub-bwrap');
    writeExecutableScript(bwrapBinary, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.9.0"; exit 0; fi
echo '{"exit-code":0}' >&3
`);
    return { checkout, adapter: new BwrapSandboxAdapter({ bwrapBinary, groupGoneTimeoutMs: 40 }) };
  }

  it('refuses preflight when even a zero-exit probe cannot be confirmed gone', async () => {
    const { adapter } = stub();
    proc.list = () => { throw Object.assign(new Error('unavailable'), { code: 'EIO' }); };
    expect(await adapter.preflight()).toMatchObject({
      ok: false,
      code: 'SANDBOX_UNAVAILABLE',
      diagnostics: { probeExitCode: 0, probeStderr: expect.stringContaining('teardown') },
    });
  });

  it.each([
    ['unreadable', true],
    ['unreadable from first stat', true],
    ['exited after failed first stat', false],
    ['unreadable member after reap', true],
    ['reused after a failed status read', false],
    ['reused', false],
    ['unrelated', false],
  ] as const)('tracks a status-only child when %s', async (scenario, uncertain) => {
    const { adapter, checkout } = stub();
    const preflight = await adapter.preflight();
    expect(preflight.ok).toBe(true);
    vi.spyOn(adapter, 'preflight').mockResolvedValue(preflight);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    // Wait for the status stat read before exiting. Only the reuse fixture has an earlier pin.
    const child = 9_000_003;
    writeExecutableScript(path.join(checkout, 'stub-bwrap'), `#!/bin/sh
echo '{"child-pid":${child}}' >&3
i=0
while [ ! -f pinned ] && [ "$i" -lt 100 ]; do sleep .01; i=$((i+1)); done
echo '{"exit-code":0}' >&3
printf '{"child-pid":9000004}' >&3
`);
    let leader: number;
    let reads = 0;
    const member = 9_000_005;
    let memberReads = 0;
    const prePinned = scenario === 'reused after a failed status read';
    proc.list = () => {
      if (prePinned && reads === 0) return [process.pid, leader, child].map(String);
      // The exit handler rechecks the pinned child before the first post-reap scan.
      if (scenario === 'unreadable member after reap' && reads >= 2 && memberReads === 0) {
        return [process.pid, member].map(String);
      }
      return [String(process.pid)];
    };
    proc.stat = (pid) => {
      leader ??= pid;
      if (pid === member) {
        if (memberReads++ > 0) throw Object.assign(new Error('unreadable'), { code: 'EIO' });
        return `${pid} (proc) S 1 ${leader} ${'0 '.repeat(16)}1 0`;
      }
      if (pid === child) {
        if (++reads === (prePinned ? 2 : 1)) writeFileSync(path.join(checkout, 'pinned'), '');
        else if (scenario === 'unreadable') throw Object.assign(new Error('unreadable'), { code: 'EIO' });
        if (prePinned && reads === 2) throw Object.assign(new Error('unreadable'), { code: 'EIO' });
        if (scenario === 'unreadable from first stat' || scenario === 'exited after failed first stat') {
          const code = reads > 1 && scenario === 'exited after failed first stat' ? 'ENOENT' : 'EACCES';
          throw Object.assign(new Error(code), { code });
        }
        if (scenario === 'unreadable member after reap' && reads > 1) {
          throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        }
      }
      const parent = pid === child && scenario !== 'unrelated' ? leader : 1;
      const start = pid === child && reads > 1 && (scenario === 'reused' || prePinned) ? 2 : 1;
      return `${pid} (proc) S ${parent} 1 ${'0 '.repeat(16)}${start} 0`;
    };
    const result = await adapter.runVerifier(
      { checkoutPath: checkout, roMounts: [] },
      { command: 'check', args: [], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(reads).toBeGreaterThan(0);
    if (prePinned) expect(reads).toBeGreaterThan(2);
    expect(kill).not.toHaveBeenCalled();
    if (scenario === 'unreadable member after reap') expect(memberReads).toBeGreaterThan(1);
    if (scenario === 'exited after failed first stat') expect(reads).toBeGreaterThan(1);
    expect(result.killReason).toBe(uncertain ? 'sandbox-error' : 'none');
    expect(result.processGroupSurvived).toBe(uncertain ? true : undefined);
  });

  it.each([
    ['readdir error', true],
    ['transient readdir error', false],
    ['unreadable tracked PID', true],
    ['missing /proc mount', true],
    ['inaccessible stat', true],
    ['malformed stat', true],
    ['vanished unrelated PID', false],
    ['reused leader', false],
    ['changed start time', true],
  ] as const)('%s', async (scenario, uncertain) => {
    const { adapter, checkout } = stub();
    const preflight = await adapter.preflight();
    expect(preflight.ok).toBe(true);
    vi.spyOn(adapter, 'preflight').mockResolvedValue(preflight);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const member = 9_000_001;
    const other = 9_000_002;
    let leader: number;
    let scans = 0;
    let memberReads = 0;
    proc.list = () => {
      scans++;
      if (scenario === 'readdir error' || (scenario === 'transient readdir error' && scans <= 3)) {
        throw Object.assign(new Error('unavailable'), { code: 'EIO' });
      }
      if (scenario === 'transient readdir error') return [String(process.pid)];
      // Pin a member on the startup snapshot. Subsequent scans miss the PID and direct
      // rechecks of that known identity fail, so an empty group cannot prove cleanup.
      if (scenario === 'unreadable tracked PID') {
        return (scans === 1 ? [process.pid, leader, member] : [process.pid]).map(String);
      }
      if (scenario === 'missing /proc mount') return [];
      const pids = [process.pid];
      if (scenario !== 'vanished unrelated PID') pids.push(member);
      if (scenario === 'reused leader') pids.push(leader);
      return [...pids, other].map(String);
    };
    proc.stat = (pid) => {
      // The first read pins the spawned bwrap PID. A reused leader has a different start.
      if (leader === undefined) leader = pid;
      if (pid === other) {
        if (scenario === 'malformed stat') return 'truncated';
        const code = scenario === 'inaccessible stat' ? 'EACCES' : 'ENOENT';
        throw Object.assign(new Error(code), { code });
      }
      const group = pid === process.pid ? 1 : leader;
      if (scenario === 'unreadable tracked PID' && pid === member && scans > 1) {
        throw Object.assign(new Error('unreadable'), { code: 'EIO' });
      }
      let start = 1;
      if (scenario === 'reused leader' && pid === leader && scans > 0) start = 2;
      if (scenario === 'changed start time' && pid === member) start = ++memberReads;
      return `${pid} (proc) S 1 ${group} ${'0 '.repeat(16)}${start} 0`;
    };
    const result = await adapter.runVerifier(
      { checkoutPath: checkout, roMounts: [] },
      { command: 'check', args: [], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.killReason).toBe(uncertain ? 'sandbox-error' : 'none');
    expect(result.processGroupSurvived).toBe(uncertain ? true : undefined);
    expect(kill).not.toHaveBeenCalled();
    if (scenario === 'transient readdir error') expect(scans).toBeGreaterThan(3);
  });
});

describe('BwrapSandboxAdapter SIGKILL escalation after bwrap exit (GOAL-75)', () => {
  it.skipIf(!HAS_PROC || !HAS_SETSID)('does not signal the reaped bwrap PID or its group id when the hard kill fires after bwrap exits', async () => {
    const dir = makeTempDir('goal-gen-bwrap-reaped-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);
    const pidFile = path.join(dir, 'bwrap.pid');
    const holderPidFile = path.join(dir, 'holder.pid');

    // The stub bwrap reports itself as inner PID 1, leaves a holder that keeps stdout open (so
    // 'close' waits for the pipe timer), and exits about 700 ms before the SIGKILL grace ends.
    const holder = `require('fs').writeFileSync(${JSON.stringify(holderPidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setTimeout(() => {}, 8000);`;
    // `/bin/sh -c 'setsid … &'` backgrounds the holder in its own session and exits at once, so the
    // holder leaves bwrap's process group and is reparented within milliseconds, before the
    // descendant tracker's next snapshot can claim it. Nothing else then kills it and releases
    // the pipes early.
    const shQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;
    const launchHolder = `setsid ${shQuote(process.execPath)} -e ${shQuote(holder)} &`;
    const stubBwrap = path.join(dir, 'stub-bwrap.mjs');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('bubblewrap 0.9.0'); process.exit(0); }
const sep = args.indexOf('--');
const cmd = args[sep + 1];
const cmdArgs = args.slice(sep + 2);
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
if (cmd === ${JSON.stringify(process.execPath)} && cmdArgs[0] === '-e' && cmdArgs[1] === 'process.exit(0)') {
  fs.writeSync(3, JSON.stringify({ 'exit-code': 0 }) + '\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
spawn('/bin/sh', ['-c', ${JSON.stringify(launchHolder)}], { stdio: ['ignore', 'inherit', 'inherit'] });
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(0), 300);
`,
    );

    const adapter = new BwrapSandboxAdapter({ bwrapBinary: stubBwrap, sigkillGraceMs: 1_000, groupGoneTimeoutMs: 2_500 });
    const kills: Array<{ pid: number; signal: unknown; at: number }> = [];
    const realKill = process.kill.bind(process);
    process.kill = ((pid: number, signal?: string | number) => {
      kills.push({ pid, signal, at: Date.now() });
      return realKill(pid, signal);
    }) as typeof process.kill;
    const started = Date.now();
    let elapsed = 0;
    try {
      const res = await adapter.runVerifier(
        { checkoutPath: checkout, roMounts: [] },
        { command: 'hang', args: [], cwd: checkout, timeoutMs: 100 },
      );
      elapsed = Date.now() - started;
      expect(res.killReason).toBe('timeout');
    } finally {
      process.kill = realKill;
      if (existsSync(holderPidFile)) {
        try {
          realKill(Number(readFileSync(holderPidFile, 'utf8')), 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }

    // The run outlived timeout + grace, so the hard kill fired while bwrap was already reaped.
    expect(elapsed).toBeGreaterThanOrEqual(100 + 1_000);
    const bwrapPid = Number(readFileSync(pidFile, 'utf8'));
    // The exit-time cleanup may probe the group with signal 0; the escalation must not SIGKILL it.
    const sigkillsAtBwrap = kills.filter(
      (k) => (k.pid === bwrapPid || k.pid === -bwrapPid) && k.signal === 'SIGKILL',
    );
    expect(sigkillsAtBwrap).toEqual([]);
  });

  it.skipIf(!HAS_PROC)('kills surviving group members by verified PID, never the group id, once bwrap is reaped (GOAL-77)', async () => {
    const dir = makeTempDir('goal-gen-bwrap-reaped-group-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);
    const pidFile = path.join(dir, 'bwrap.pid');
    const memberPidFile = path.join(dir, 'member.pid');

    // The member stays in bwrap's process group, ignores SIGTERM and outlives bwrap, so the
    // group is still populated when the exit and close cleanup run after the reap. Before
    // GOAL-77 that cleanup sent SIGKILL to -bwrapPid.
    const member = `process.on('SIGTERM', () => {}); setTimeout(() => {}, 8000);`;
    const stubBwrap = path.join(dir, 'stub-bwrap.mjs');
    writeExecutableScript(
      stubBwrap,
      `#!${process.execPath}
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('bubblewrap 0.9.0'); process.exit(0); }
const sep = args.indexOf('--');
const cmd = args[sep + 1];
const cmdArgs = args.slice(sep + 2);
fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }) + '\\n');
if (cmd === ${JSON.stringify(process.execPath)} && cmdArgs[0] === '-e' && cmdArgs[1] === 'process.exit(0)') {
  fs.writeSync(3, JSON.stringify({ 'exit-code': 0 }) + '\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const memberChild = spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(member)}], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(memberPidFile)}, String(memberChild.pid));
// Exit at once, so the member is usually reparented before any tracker snapshot reaches it and
// only the post-reap group cleanup can find it.
fs.writeSync(3, JSON.stringify({ 'exit-code': 0 }) + '\\n');
process.exit(0);
`,
    );

    const adapter = new BwrapSandboxAdapter({ bwrapBinary: stubBwrap, groupGoneTimeoutMs: 2_500 });
    const kills: Array<{ pid: number; signal: unknown }> = [];
    const realKill = process.kill.bind(process);
    process.kill = ((pid: number, signal?: string | number) => {
      kills.push({ pid, signal });
      return realKill(pid, signal);
    }) as typeof process.kill;
    let memberPid: number | undefined;
    try {
      const res = await adapter.runVerifier(
        { checkoutPath: checkout, roMounts: [] },
        { command: 'hang', args: [], cwd: checkout, timeoutMs: 10_000 },
      );
      expect(res.killReason).toBe('none');
      memberPid = Number(readFileSync(memberPidFile, 'utf8'));
    } finally {
      process.kill = realKill;
      if (existsSync(memberPidFile)) {
        try {
          realKill(Number(readFileSync(memberPidFile, 'utf8')), 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }

    const bwrapPid = Number(readFileSync(pidFile, 'utf8'));
    // bwrap exited on its own, so every SIGKILL came from the post-reap cleanup paths.
    expect(kills.filter((k) => (k.pid === bwrapPid || k.pid === -bwrapPid) && k.signal === 'SIGKILL')).toEqual([]);
    expect(kills.some((k) => k.pid === memberPid && k.signal === 'SIGKILL')).toBe(true);
    // A killed member may linger as a zombie until its new parent reaps it, so read its state.
    let memberState = 'gone';
    try {
      const stat = readFileSync(`/proc/${memberPid}/stat`, 'utf8');
      memberState = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] ?? 'gone';
    } catch {
      // already reaped
    }
    expect(['gone', 'Z', 'X']).toContain(memberState);
  });
});

describe('BwrapSandboxAdapter mount ordering, path validation & stripped env (TBX-R2, TBX-R4, TBX-R6)', () => {
  it('mounts --bind checkout BEFORE sorted shallow-to-deep --ro-bind roMounts and sets namespaces', () => {
    const dir = makeTempDir('goal-gen-bwrap-args-');
    const checkout = path.join(dir, 'checkout');
    const targetRepo = path.join(dir, 'target');
    const deepSource = path.join(targetRepo, 'packages', 'app', 'node_modules');
    const shallowSource = path.join(targetRepo, 'node_modules');
    mkdirSync(checkout, { recursive: true });
    mkdirSync(deepSource, { recursive: true });
    mkdirSync(shallowSource, { recursive: true });

    const extraRoDir = path.join(dir, 'extra-toolchain');
    mkdirSync(extraRoDir, { recursive: true });

    const workerArgs = buildWorkerBwrapArgs(
      {
        checkoutPath: checkout,
        authMode: 'subscription',
        extraRoBinds: [{ source: extraRoDir }],
        roMounts: [
          { source: deepSource, target: path.join(checkout, 'packages', 'app', 'node_modules') },
          { source: shallowSource, target: path.join(checkout, 'node_modules') },
        ],
      },
      { command: process.execPath, args: ['-v'], cwd: checkout, timeoutMs: 2_000 },
    );

    const tmpfsIdx = workerArgs.indexOf('--tmpfs');
    const extraRoIdx = workerArgs.indexOf(extraRoDir);
    const bindIdx = workerArgs.indexOf('--bind');
    const shallowIdx = workerArgs.indexOf(shallowSource);
    const deepIdx = workerArgs.indexOf(deepSource);
    expect(tmpfsIdx).toBeGreaterThanOrEqual(0);
    expect(extraRoIdx).toBeGreaterThan(tmpfsIdx);
    expect(bindIdx).toBeGreaterThan(extraRoIdx);
    expect(workerArgs[tmpfsIdx + 1]).toBe('/tmp');
    expect(shallowIdx).toBeGreaterThan(bindIdx);
    expect(deepIdx).toBeGreaterThan(shallowIdx);
    expect(workerArgs).toContain('--tmpfs');
    expect(workerArgs).toContain('/tmp');
    expect(workerArgs).toContain('/home/sandbox');
    expect(workerArgs).toContain('--unshare-pid');
    expect(workerArgs).toContain('--unshare-ipc');
    expect(workerArgs).toContain('--unshare-uts');
    expect(workerArgs).toContain('--die-with-parent');
    expect(workerArgs).toContain('--new-session');
    expect(workerArgs).not.toContain('--unshare-net');

    const tmpHomeWorkerArgs = buildWorkerBwrapArgs(
      {
        checkoutPath: checkout,
        authMode: 'subscription',
        roMounts: [{ source: shallowSource, target: 'node_modules' }],
        sandboxHome: '/tmp/sandbox-home',
      },
      { command: process.execPath, args: ['-v'], cwd: checkout, timeoutMs: 2_000 },
    );
    const tmpHomeTmpfsIdx = tmpHomeWorkerArgs.indexOf('--tmpfs');
    const tmpHomeBindIdx = tmpHomeWorkerArgs.indexOf('--bind');
    const tmpHomeMountIdx = tmpHomeWorkerArgs.indexOf('/tmp/sandbox-home');
    expect(tmpHomeTmpfsIdx).toBeGreaterThanOrEqual(0);
    expect(tmpHomeWorkerArgs[tmpHomeTmpfsIdx + 1]).toBe('/tmp');
    expect(tmpHomeTmpfsIdx).toBeLessThan(tmpHomeBindIdx);
    expect(tmpHomeMountIdx).toBeGreaterThan(tmpHomeBindIdx);

    const stagedDir = makeTempDir('goal-gen-bwrap-staged-');
    const stagedTmpHomeWorkerArgs = buildWorkerBwrapArgs(
      {
        checkoutPath: checkout,
        authMode: 'subscription',
        roMounts: [],
        sandboxHome: '/tmp/sandbox-home',
      },
      { command: process.execPath, args: ['-v'], cwd: checkout, timeoutMs: 2_000 },
      { stagedHomeDir: stagedDir },
    );
    expect(stagedTmpHomeWorkerArgs.indexOf('--tmpfs')).toBeLessThan(
      stagedTmpHomeWorkerArgs.indexOf('--bind'),
    );
    expect(stagedTmpHomeWorkerArgs.indexOf(stagedDir)).toBeGreaterThan(
      stagedTmpHomeWorkerArgs.indexOf('--bind'),
    );

    const netIsolatedWorkerArgs = buildWorkerBwrapArgs(
      {
        checkoutPath: checkout,
        authMode: 'subscription',
        roMounts: [],
        unshareNet: true,
      },
      { command: process.execPath, args: ['-v'], cwd: checkout, timeoutMs: 2_000 },
    );
    expect(netIsolatedWorkerArgs).toContain('--unshare-net');

    const verifierArgs = buildVerifierBwrapArgs(
      {
        checkoutPath: checkout,
        extraRoBinds: [{ source: extraRoDir }],
        roMounts: [{ source: shallowSource, target: 'node_modules' }],
      },
      { command: process.execPath, args: ['-v'], cwd: checkout, timeoutMs: 2_000 },
    );
    const verifierTmpfsIdx = verifierArgs.indexOf('--tmpfs');
    const verifierExtraRoIdx = verifierArgs.indexOf(extraRoDir);
    const verifierBindIdx = verifierArgs.indexOf('--bind');
    expect(verifierTmpfsIdx).toBeGreaterThanOrEqual(0);
    expect(verifierArgs[verifierTmpfsIdx + 1]).toBe('/tmp');
    expect(verifierExtraRoIdx).toBeGreaterThan(verifierTmpfsIdx);
    expect(verifierBindIdx).toBeGreaterThan(verifierExtraRoIdx);
    expect(verifierArgs).toContain('--unshare-net');
    expect(verifierArgs).not.toContain('/etc/resolv.conf');
    expect(verifierArgs.indexOf(shallowSource)).toBeGreaterThan(verifierBindIdx);
  });

  it('never auto-mounts $HOME credential trees (.claude, .local, ~/bin) and scopes versioned leaves', () => {
    const dir = makeTempDir('goal-gen-bwrap-home-prefix-');
    const fakeHome = path.join(dir, 'fake-home');
    const checkout = path.join(dir, 'checkout');
    const claudeBinDir = path.join(fakeHome, '.claude', 'bin');
    const localBinDir = path.join(fakeHome, '.local', 'bin');
    const userBinDir = path.join(fakeHome, 'bin');
    const miseNodeLeaf = path.join(fakeHome, '.local', 'share', 'mise', 'installs', 'node', '22.22.2');
    const miseNodeBinDir = path.join(miseNodeLeaf, 'bin');
    const claudeVerLeaf = path.join(fakeHome, '.local', 'share', 'claude', 'versions', '2.1.5');
    const claudeVerBinDir = path.join(claudeVerLeaf, 'bin');

    mkdirSync(checkout, { recursive: true });
    mkdirSync(claudeBinDir, { recursive: true });
    mkdirSync(localBinDir, { recursive: true });
    mkdirSync(userBinDir, { recursive: true });
    mkdirSync(miseNodeBinDir, { recursive: true });
    mkdirSync(claudeVerBinDir, { recursive: true });

    const claudeHiddenBin = path.join(claudeBinDir, 'claude');
    const localToolBin = path.join(localBinDir, 'tool');
    const userToolBin = path.join(userBinDir, 'tool');
    const miseNodeBin = path.join(miseNodeBinDir, 'node');
    const claudeVerBin = path.join(claudeVerBinDir, 'claude');
    for (const bin of [claudeHiddenBin, localToolBin, userToolBin, miseNodeBin, claudeVerBin]) {
      writeExecutableScript(bin, '#!/usr/bin/env sh\nexit 0\n');
    }

    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;

      for (const cmd of [claudeHiddenBin, localToolBin, userToolBin]) {
        const verifierArgs = buildVerifierBwrapArgs(
          { checkoutPath: checkout, roMounts: [] },
          { command: cmd, args: [], cwd: checkout, timeoutMs: 1_000 },
        );
        const workerArgs = buildWorkerBwrapArgs(
          { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
          { command: cmd, args: [], cwd: checkout, timeoutMs: 1_000 },
        );
        for (const args of [verifierArgs, workerArgs]) {
          expect(args).not.toContain(fakeHome);
          expect(args).not.toContain(path.join(fakeHome, '.claude'));
          expect(args).not.toContain(claudeBinDir);
          expect(args).not.toContain(path.join(fakeHome, '.local'));
          expect(args).not.toContain(localBinDir);
          expect(args).not.toContain(userBinDir);
        }
        expect(buildVerifierEnv({ checkoutPath: checkout, roMounts: [] }, cmd).PATH).not.toContain(fakeHome);
        expect(
          buildWorkerEnv({ checkoutPath: checkout, roMounts: [], authMode: 'subscription' }, cmd).PATH,
        ).not.toContain(fakeHome);
      }

      // Node version-manager leaf is allowed, but never its parent roots (.local, .local/share).
      const verifierNodeArgs = buildVerifierBwrapArgs(
        { checkoutPath: checkout, roMounts: [] },
        { command: miseNodeBin, args: [], cwd: checkout, timeoutMs: 1_000 },
      );
      expect(verifierNodeArgs).toContain(miseNodeLeaf);
      expect(verifierNodeArgs).not.toContain(path.join(fakeHome, '.local'));
      expect(verifierNodeArgs).not.toContain(path.join(fakeHome, '.local', 'share'));

      // Worker-only Claude versioned leaf is allowed for worker, NEVER for verifier.
      const workerClaudeArgs = buildWorkerBwrapArgs(
        { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
        { command: claudeVerBin, args: [], cwd: checkout, timeoutMs: 1_000 },
      );
      expect(workerClaudeArgs).toContain(claudeVerLeaf);
      expect(workerClaudeArgs).not.toContain(path.join(fakeHome, '.local'));
      expect(workerClaudeArgs).not.toContain(path.join(fakeHome, '.local', 'share'));
      expect(workerClaudeArgs).not.toContain(path.join(fakeHome, '.local', 'share', 'claude'));
      expect(workerClaudeArgs).not.toContain(path.join(fakeHome, '.local', 'share', 'claude', 'versions'));

      const verifierClaudeArgs = buildVerifierBwrapArgs(
        { checkoutPath: checkout, roMounts: [] },
        { command: claudeVerBin, args: [], cwd: checkout, timeoutMs: 1_000 },
      );
      expect(verifierClaudeArgs).not.toContain(claudeVerLeaf);
      expect(verifierClaudeArgs).not.toContain(claudeVerBinDir);
      expect(buildVerifierEnv({ checkoutPath: checkout, roMounts: [] }, claudeVerBin).PATH).not.toContain(
        '.local/share/claude',
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it('resolves native ~/.local/bin/claude symlink to mounted versioned binary in worker trailing command (TBX-R4)', () => {
    const dir = makeTempDir('goal-gen-bwrap-native-claude-');
    const fakeHome = path.join(dir, 'fake-home');
    const checkout = path.join(dir, 'checkout');
    const localBinDir = path.join(fakeHome, '.local', 'bin');
    const claudeVersionsDir = path.join(fakeHome, '.local', 'share', 'claude', 'versions');
    const claudeVerFile = path.join(claudeVersionsDir, '2.1.332');
    const claudeSymlink = path.join(localBinDir, 'claude');

    mkdirSync(checkout, { recursive: true });
    mkdirSync(localBinDir, { recursive: true });
    mkdirSync(claudeVersionsDir, { recursive: true });
    writeExecutableScript(claudeVerFile, '#!/usr/bin/env sh\nexit 0\n');
    symlinkSync(claudeVerFile, claudeSymlink);

    const prevHome = process.env.HOME;
    const prevPath = process.env.PATH;
    try {
      process.env.HOME = fakeHome;
      process.env.PATH = `${localBinDir}${path.delimiter}${prevPath ?? ''}`;

      // 1. Resolved via PATH ('claude')
      const pathArgs = buildWorkerBwrapArgs(
        { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
        { command: 'claude', args: ['-p', 'hello'], cwd: checkout, timeoutMs: 1_000 },
      );
      expect(pathArgs).toContain(claudeVerFile);
      expect(pathArgs).not.toContain(localBinDir);
      expect(pathArgs).not.toContain(claudeVersionsDir);
      expect(pathArgs).not.toContain(path.join(fakeHome, '.local'));
      const pathSepIdx = pathArgs.indexOf('--');
      expect(pathArgs.slice(pathSepIdx + 1)).toEqual([claudeVerFile, '-p', 'hello']);
      const workerEnv = buildWorkerEnv(
        { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
        'claude',
      );
      expect(workerEnv.PATH).not.toContain(localBinDir);
      expect(workerEnv.PATH).not.toContain(claudeVersionsDir);

      // 2. Resolved via explicit absolute $HOME/.local/bin/claude
      const absArgs = buildWorkerBwrapArgs(
        { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
        { command: claudeSymlink, args: ['--version'], cwd: checkout, timeoutMs: 1_000 },
      );
      expect(absArgs).toContain(claudeVerFile);
      expect(absArgs).not.toContain(localBinDir);
      const absSepIdx = absArgs.indexOf('--');
      expect(absArgs.slice(absSepIdx + 1)).toEqual([claudeVerFile, '--version']);

      // 3. Verifier never mounts or rewrites to worker-only Claude versioned leaf
      const verifierArgs = buildVerifierBwrapArgs(
        { checkoutPath: checkout, roMounts: [] },
        { command: 'claude', args: ['--version'], cwd: checkout, timeoutMs: 1_000 },
      );
      expect(verifierArgs).not.toContain(claudeVerFile);
      expect(verifierArgs).not.toContain(localBinDir);
      const verifierSepIdx = verifierArgs.indexOf('--');
      expect(verifierArgs.slice(verifierSepIdx + 1)).toEqual(['claude', '--version']);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it('rejects extraRoBinds targeting symlinked checkoutPath, invalid nested roMounts, credentialBind escapes, and sandboxHome overlap', () => {
    const dir = makeTempDir('goal-gen-bwrap-hardening-');
    const realCheckout = path.join(dir, 'real-checkout');
    const symCheckout = path.join(dir, 'sym-checkout');
    const depsOuter = path.join(dir, 'deps-outer');
    const depsInner = path.join(dir, 'deps-inner');
    const credFile = path.join(dir, 'cred.json');
    mkdirSync(realCheckout, { recursive: true });
    mkdirSync(depsOuter, { recursive: true });
    mkdirSync(depsInner, { recursive: true });
    writeFileSync(credFile, '{"token":"test"}', 'utf8');
    symlinkSync(realCheckout, symCheckout);

    // extraRoBinds targeting inside symlinked checkoutPath or using relative target
    expect(() =>
      buildVerifierBwrapArgs(
        {
          checkoutPath: symCheckout,
          roMounts: [],
          extraRoBinds: [{ source: depsOuter, target: path.join(symCheckout, 'bypass_ro') }],
        },
        { command: 'true', args: [], cwd: symCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/checkoutPath/);

    expect(() =>
      buildWorkerBwrapArgs(
        {
          checkoutPath: symCheckout,
          roMounts: [],
          authMode: 'subscription',
          extraRoBinds: [{ source: depsOuter, target: 'relative_bypass' }],
        },
        { command: 'true', args: [], cwd: symCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/checkoutPath/);

    // Invalid nested roMount: missing mountpoint inside outer roMount.source
    expect(() =>
      buildVerifierBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [
            { source: depsOuter, target: 'nested_deps' },
            { source: depsInner, target: 'nested_deps/missing_sub/inner' },
          ],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/nested roMount mountpoint does not exist/);

    // Invalid nested roMount: symlink inside outer roMount.source
    const outside = path.join(dir, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(depsOuter, 'sym_sub'));
    expect(() =>
      buildVerifierBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [
            { source: depsOuter, target: 'nested_deps' },
            { source: depsInner, target: 'nested_deps/sym_sub/inner' },
          ],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/symlink/);

    // Invalid nested roMount: type mismatch inside outer roMount.source
    writeFileSync(path.join(depsOuter, 'file_slot'), 'not-a-dir', 'utf8');
    expect(() =>
      buildVerifierBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [
            { source: depsOuter, target: 'nested_deps' },
            { source: depsInner, target: 'nested_deps/file_slot' },
          ],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/type mismatch/);

    // Valid nested roMount: real subdir inside outer roMount.source with matching type
    mkdirSync(path.join(depsOuter, 'valid_sub', 'inner'), { recursive: true });
    const validNestedArgs = buildVerifierBwrapArgs(
      {
        checkoutPath: realCheckout,
        roMounts: [
          { source: depsInner, target: 'nested_deps/valid_sub/inner' },
          { source: depsOuter, target: 'nested_deps' },
        ],
      },
      { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
    );
    expect(validNestedArgs.indexOf(depsOuter)).toBeLessThan(validNestedArgs.indexOf(depsInner));

    // credentialBinds relative and absolute target escaping sandboxHome
    for (const badCredTarget of [
      '../outside_home_escape',
      path.join(realCheckout, '.git', 'hooks', 'post-checkout'),
      '/etc/passwd',
      '/home/other/creds.json',
    ]) {
      expect(() =>
        buildWorkerBwrapArgs(
          {
            checkoutPath: realCheckout,
            roMounts: [],
            authMode: 'subscription',
            credentialBinds: [{ source: credFile, target: badCredTarget, readOnly: false }],
          },
          { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/escapes sandboxHome/);
    }

    // credentialBinds absolute target inside sandboxHome is permitted
    const validAbsCredArgs = buildWorkerBwrapArgs(
      {
        checkoutPath: realCheckout,
        roMounts: [],
        authMode: 'subscription',
        credentialBinds: [{ source: credFile, target: '/home/sandbox/.claude/creds.json' }],
      },
      { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
    );
    expect(validAbsCredArgs).toContain('/home/sandbox/.claude/creds.json');

    // sandboxHome overlapping checkoutPath (equal, inside, and parent)
    for (const badHome of [realCheckout, path.join(realCheckout, 'subhome'), path.dirname(realCheckout)]) {
      expect(() =>
        buildWorkerBwrapArgs(
          {
            checkoutPath: realCheckout,
            roMounts: [],
            authMode: 'subscription',
            sandboxHome: badHome,
          },
          { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/overlap checkoutPath/);
    }

    // extraRoBinds targeting reserved system mountpoints
    for (const reservedTarget of ['/', '/tmp', '/proc', '/dev', '/usr', '/bin', '/lib', '/lib64', '/sbin']) {
      expect(() =>
        buildVerifierBwrapArgs(
          {
            checkoutPath: realCheckout,
            roMounts: [],
            extraRoBinds: [{ source: depsOuter, target: reservedTarget }],
          },
          { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/reserved system mountpoint/);
      expect(() =>
        buildWorkerBwrapArgs(
          {
            checkoutPath: realCheckout,
            roMounts: [],
            authMode: 'subscription',
            extraRoBinds: [{ source: depsOuter, target: reservedTarget }],
          },
          { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/reserved system mountpoint/);
    }

    // extraRoBinds targeting ancestor of checkoutPath (direct or via symlink)
    const symParentToCheckoutParent = path.join(dir, 'sym-parent');
    symlinkSync(path.dirname(realCheckout), symParentToCheckoutParent);
    for (const ancestorTarget of [
      path.dirname(realCheckout),
      path.dirname(symCheckout),
      symParentToCheckoutParent,
    ]) {
      expect(() =>
        buildVerifierBwrapArgs(
          {
            checkoutPath: symCheckout,
            roMounts: [],
            extraRoBinds: [{ source: depsOuter, target: ancestorTarget }],
          },
          { command: 'true', args: [], cwd: symCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/ancestor of checkoutPath/);
    }

    // extraRoBinds overlapping sandboxHome (inside, equal, and parent of sandboxHome)
    expect(() =>
      buildWorkerBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [],
          authMode: 'subscription',
          sandboxHome: '/tmp/custom-sandbox-home',
          extraRoBinds: [{ source: depsOuter, target: '/tmp/custom-sandbox-home/tool' }],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/overlap sandboxHome/);
    expect(() =>
      buildWorkerBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [],
          authMode: 'subscription',
          sandboxHome: '/tmp/custom-sandbox-home',
          extraRoBinds: [{ source: depsOuter, target: '/tmp/custom-sandbox-home' }],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/overlap sandboxHome/);
    expect(() =>
      buildWorkerBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [],
          authMode: 'subscription',
          sandboxHome: '/tmp/custom-sandbox-home/sub',
          extraRoBinds: [{ source: depsOuter, target: '/tmp/custom-sandbox-home' }],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/overlap sandboxHome/);

    // sandboxHome === '/tmp' rejected when stagedHomeDir or homeSeedFiles is active
    const stagedDir = makeTempDir('goal-gen-bwrap-tmp-home-stage-');
    expect(() =>
      buildWorkerBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [],
          authMode: 'subscription',
          sandboxHome: '/tmp',
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        { stagedHomeDir: stagedDir },
      ),
    ).toThrow(/sandboxHome cannot be \/tmp/);
    expect(() =>
      buildWorkerBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [],
          authMode: 'subscription',
          sandboxHome: '/tmp',
          homeSeedFiles: [{ source: credFile, relativeTarget: 'cred.json' }],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      ),
    ).toThrow(/sandboxHome cannot be \/tmp/);

    // verifier extraRoBinds blocks $HOME/.claude.json, .npmrc, .netrc, .git-credentials (including symlinks)
    const fakeHome = path.join(dir, 'fake-home-sensitive');
    mkdirSync(fakeHome, { recursive: true });
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      for (const sensitiveFile of ['.claude.json', '.npmrc', '.netrc', '.git-credentials']) {
        const sensitivePath = path.join(fakeHome, sensitiveFile);
        writeFileSync(sensitivePath, 'secret', 'utf8');
        expect(() =>
          buildVerifierBwrapArgs(
            {
              checkoutPath: realCheckout,
              roMounts: [],
              extraRoBinds: [{ source: sensitivePath }],
            },
            { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
          ),
        ).toThrow(/credential/);
      }
      const symlinkOutside = path.join(dir, 'outside-link-claude-json');
      symlinkSync(path.join(fakeHome, '.claude.json'), symlinkOutside);
      expect(() =>
        buildVerifierBwrapArgs(
          {
            checkoutPath: realCheckout,
            roMounts: [],
            extraRoBinds: [{ source: symlinkOutside }],
          },
          { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/credential/);

      // worker extraRoBinds also rejects host HOME, credential dirs, and ~/.local{,/share/claude}
      const sshDir = path.join(fakeHome, '.ssh');
      const awsDir = path.join(fakeHome, '.aws');
      const claudeDir = path.join(fakeHome, '.claude');
      const localShareClaude = path.join(fakeHome, '.local', 'share', 'claude');
      mkdirSync(sshDir, { recursive: true });
      mkdirSync(awsDir, { recursive: true });
      mkdirSync(claudeDir, { recursive: true });
      mkdirSync(localShareClaude, { recursive: true });

      expect(() =>
        buildWorkerBwrapArgs(
          {
            checkoutPath: realCheckout,
            roMounts: [],
            authMode: 'subscription',
            extraRoBinds: [{ source: fakeHome }],
          },
          { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
        ),
      ).toThrow(/host HOME/);

      for (const forbiddenSource of [
        sshDir,
        awsDir,
        claudeDir,
        localShareClaude,
        path.join(fakeHome, '.local'),
      ]) {
        expect(() =>
          buildWorkerBwrapArgs(
            {
              checkoutPath: realCheckout,
              roMounts: [],
              authMode: 'subscription',
              extraRoBinds: [{ source: forbiddenSource }],
            },
            { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
          ),
        ).toThrow(/credential/);
      }

      // roMounts also rejects host HOME and credential paths in both worker and verifier profiles
      for (const badMount of [fakeHome, awsDir, sshDir, claudeDir]) {
        expect(() =>
          buildWorkerBwrapArgs(
            {
              checkoutPath: realCheckout,
              roMounts: [{ source: badMount, target: 'deps' }],
              authMode: 'subscription',
            },
            { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
          ),
        ).toThrow(/roMount source must not expose/);
        expect(() =>
          buildVerifierBwrapArgs(
            {
              checkoutPath: realCheckout,
              roMounts: [{ source: badMount, target: 'deps' }],
            },
            { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
          ),
        ).toThrow(/roMount source must not expose/);
      }

      // Non-sensitive subdirectories under $HOME (e.g. $HOME/projects/repo/node_modules) remain permitted
      const safeHomeSubdir = path.join(fakeHome, 'projects', 'repo', 'node_modules');
      mkdirSync(safeHomeSubdir, { recursive: true });
      const workerSafeArgs = buildWorkerBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [{ source: safeHomeSubdir, target: 'node_modules' }],
          authMode: 'subscription',
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      );
      expect(workerSafeArgs).toContain(realpathSync(safeHomeSubdir));
      const verifierSafeArgs = buildVerifierBwrapArgs(
        {
          checkoutPath: realCheckout,
          roMounts: [{ source: safeHomeSubdir, target: 'node_modules' }],
        },
        { command: 'true', args: [], cwd: realCheckout, timeoutMs: 1_000 },
      );
      expect(verifierSafeArgs).toContain(realpathSync(safeHomeSubdir));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it('rejects cwd escapes and symlinked/escaping roMounts before spawn', () => {
    const dir = makeTempDir('goal-gen-bwrap-escape-');
    const checkout = path.join(dir, 'checkout');
    const outside = path.join(dir, 'outside');
    const targetRepo = path.join(dir, 'target');
    mkdirSync(checkout);
    mkdirSync(outside);
    mkdirSync(path.join(targetRepo, 'deps'), { recursive: true });

    const symlinkCwd = path.join(checkout, 'escape-cwd');
    symlinkSync(outside, symlinkCwd);
    expect(() =>
      buildVerifierBwrapArgs(
        { checkoutPath: checkout, roMounts: [] },
        { command: 'true', args: [], cwd: symlinkCwd, timeoutMs: 1_000 },
      ),
    ).toThrow(/escapes checkoutPath/);

    expect(() =>
      buildWorkerBwrapArgs(
        { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
        { command: 'true', args: [], cwd: outside, timeoutMs: 1_000 },
      ),
    ).toThrow(/escapes checkoutPath/);

    const symlinkRoDest = path.join(checkout, 'deps');
    symlinkSync(outside, symlinkRoDest);
    expect(() =>
      buildVerifierBwrapArgs(
        {
          checkoutPath: checkout,
          roMounts: [{ source: path.join(targetRepo, 'deps'), target: 'deps' }],
        },
        { command: 'true', args: [], cwd: checkout, timeoutMs: 1_000 },
      ),
    ).toThrow(/symlink/);

    expect(() =>
      buildVerifierBwrapArgs(
        {
          checkoutPath: checkout,
          roMounts: [{ source: path.join(targetRepo, 'deps'), target: '.git/hooks' }],
        },
        { command: 'true', args: [], cwd: checkout, timeoutMs: 1_000 },
      ),
    ).toThrow(/\.git/);

    if (process.env.HOME && existsSync(process.env.HOME)) {
      expect(() =>
        buildWorkerBwrapArgs(
          {
            checkoutPath: checkout,
            roMounts: [],
            authMode: 'subscription',
            credentialBinds: [{ source: process.env.HOME! }],
          },
          { command: 'true', args: [], cwd: checkout, timeoutMs: 1_000 },
        ),
      ).toThrow(/host HOME/);

      expect(() =>
        buildVerifierBwrapArgs(
          {
            checkoutPath: checkout,
            roMounts: [],
            extraRoBinds: [{ source: process.env.HOME! }],
          },
          { command: 'true', args: [], cwd: checkout, timeoutMs: 1_000 },
        ),
      ).toThrow(/host HOME/);
    }
  });

  it('builds strict allowlist-only verifier env and auth-scoped worker env', () => {
    const dir = makeTempDir('goal-gen-bwrap-env-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);

    const prevEnv = { ...process.env };
    try {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-host-secret';
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-host-secret';
      process.env.OPENAI_API_KEY = 'sk-openai-secret';
      process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret';
      process.env.GH_TOKEN = 'ghp_secret';
      process.env.GITHUB_TOKEN = 'github_pat_secret';
      process.env.NPM_TOKEN = 'npm_secret';
      process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent.sock';

      const verifierEnv = buildVerifierEnv({
        checkoutPath: checkout,
        roMounts: [],
        safeEnv: { NODE_ENV: 'test', CI: 'true' },
      });
      expect(verifierEnv.HOME).toBe('/tmp');
      expect(verifierEnv.TMPDIR).toBe('/tmp');
      expect(verifierEnv.NODE_ENV).toBe('test');
      expect(verifierEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(verifierEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(verifierEnv.OPENAI_API_KEY).toBeUndefined();
      expect(verifierEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(verifierEnv.GH_TOKEN).toBeUndefined();
      expect(verifierEnv.GITHUB_TOKEN).toBeUndefined();
      expect(verifierEnv.NPM_TOKEN).toBeUndefined();
      expect(verifierEnv.SSH_AUTH_SOCK).toBeUndefined();

      expect(() =>
        buildVerifierEnv({
          checkoutPath: checkout,
          roMounts: [],
          safeEnv: { GH_TOKEN: 'leaked' },
        }),
      ).toThrow(/rejected credential/);

      const subWorkerEnv = buildWorkerEnv({
        checkoutPath: checkout,
        roMounts: [],
        authMode: 'subscription',
        env: { ANTHROPIC_API_KEY: 'should-be-stripped' },
      });
      expect(subWorkerEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(subWorkerEnv.GH_TOKEN).toBeUndefined();
      expect(subWorkerEnv.HOME).toBe('/home/sandbox');
      expect(subWorkerEnv.TMPDIR).toBe('/tmp');
      expect(subWorkerEnv.GIT_CONFIG_GLOBAL).toBe('/dev/null');

      const apiWorkerEnv = buildWorkerEnv({
        checkoutPath: checkout,
        roMounts: [],
        authMode: 'api-key',
      });
      expect(apiWorkerEnv.ANTHROPIC_API_KEY).toBe('sk-ant-host-secret');
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
    }
  });
});

it('requires real bwrap kernel confinement when CI=true or GOAL_GEN_REQUIRE_BWRAP=1 (TBX-R35, A2)', () => {
  if (process.env.CI === 'true' || process.env.GOAL_GEN_REQUIRE_BWRAP === '1') {
    expect(
      probe.ok,
      probe.ok ? undefined : `${probe.message}\nHints: ${probe.diagnostics.hints.join('; ')}`,
    ).toBe(true);
  }
});

describe.skipIf(!probe.ok)('real bwrap kernel confinement fixtures (TBX-R3..R7, TBX-R35, A2)', () => {
  it('preflight() succeeds and mints a valid SandboxPreflightProof', async () => {
    const adapter = new BwrapSandboxAdapter();
    const res = await adapter.preflight();
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(isSandboxPreflightProof(res.proof)).toBe(true);
    expect(res.bwrapPath).toBeTruthy();

    const proof = await assertSandboxAvailable(adapter);
    expect(isSandboxPreflightProof(proof)).toBe(true);
  });

  it('denies reading host secrets and writing outside checkoutPath while isolating /tmp', async () => {
    const dir = makeTempDir('goal-gen-bwrap-rw-');
    const checkout = path.join(dir, 'checkout');
    const outsideDir = path.join(dir, 'outside');
    const secretFile = path.join(outsideDir, 'id_rsa');
    const hostTmpProbe = path.join(tmpdir(), `goal-gen-host-tmp-${randomUUID()}`);
    mkdirSync(checkout);
    mkdirSync(outsideDir);
    writeFileSync(secretFile, 'TOP-SECRET-KEY', 'utf8');

    const adapter = new BwrapSandboxAdapter();
    const res = await adapter.runWorker(
      { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
      {
        command: process.execPath,
        args: [
          '-e',
          `
const fs = require('node:fs');
const path = require('node:path');
let readErr = null;
try { fs.readFileSync(${JSON.stringify(secretFile)}, 'utf8'); } catch (e) { readErr = e.code; }
let writeErr = null;
try { fs.writeFileSync(${JSON.stringify(path.join(outsideDir, 'escape.txt'))}, 'pwn'); } catch (e) { writeErr = e.code; }
fs.writeFileSync(${JSON.stringify(path.join(checkout, 'allowed.txt'))}, 'ok');
fs.writeFileSync(${JSON.stringify(hostTmpProbe)}, 'sandbox-only-tmp');
console.log(JSON.stringify({ readErr, writeErr, tmpExistsInside: fs.existsSync(${JSON.stringify(hostTmpProbe)}), home: process.env.HOME }));
`,
        ],
        cwd: checkout,
        timeoutMs: 10_000,
      },
    );

    expect(res.killReason).toBe('none');
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout.trim()) as {
      readErr: string | null;
      writeErr: string | null;
      tmpExistsInside: boolean;
      home: string;
    };
    expect(parsed.readErr).toBe('ENOENT');
    expect(parsed.writeErr).toBe('ENOENT');
    expect(parsed.tmpExistsInside).toBe(true);
    expect(parsed.home).toBe('/home/sandbox');
    expect(existsSync(path.join(checkout, 'allowed.txt'))).toBe(true);
    expect(existsSync(path.join(outsideDir, 'escape.txt'))).toBe(false);
    expect(existsSync(hostTmpProbe)).toBe(false);
  });

  it('enforces kernel EROFS on roMounts inside both runWorker and runVerifier', async () => {
    const dir = makeTempDir('goal-gen-bwrap-erofs-');
    const targetRepo = path.join(dir, 'target-repo');
    const depsSource = path.join(targetRepo, 'deps');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(depsSource, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(path.join(depsSource, 'package.txt'), 'immutable-dep\n', 'utf8');

    const script = `
const fs = require('node:fs');
const targetFile = ${JSON.stringify(path.join(checkout, 'deps', 'package.txt'))};
const content = fs.readFileSync(targetFile, 'utf8').trim();
let writeErr = null;
try { fs.writeFileSync(${JSON.stringify(path.join(checkout, 'deps', 'mutated.txt'))}, 'bad'); } catch (e) { writeErr = e.code; }
let unlinkErr = null;
try { fs.unlinkSync(targetFile); } catch (e) { unlinkErr = e.code; }
console.log(JSON.stringify({ content, writeErr, unlinkErr }));
`;

    const adapter = new BwrapSandboxAdapter();
    for (const mode of ['worker', 'verifier'] as const) {
      const res =
        mode === 'worker'
          ? await adapter.runWorker(
              {
                checkoutPath: checkout,
                roMounts: [{ source: depsSource, target: path.join(checkout, 'deps') }],
                authMode: 'subscription',
              },
              { command: process.execPath, args: ['-e', script], cwd: checkout, timeoutMs: 10_000 },
            )
          : await adapter.runVerifier(
              {
                checkoutPath: checkout,
                roMounts: [{ source: depsSource, target: 'deps' }],
              },
              { command: process.execPath, args: ['-e', script], cwd: checkout, timeoutMs: 10_000 },
            );

      expect(res.killReason).toBe('none');
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as {
        content: string;
        writeErr: string | null;
        unlinkErr: string | null;
      };
      expect(parsed.content).toBe('immutable-dep');
      expect(parsed.writeErr).toBe('EROFS');
      expect(parsed.unlinkErr).toBe('EROFS');
    }
    expect(readFileSync(path.join(depsSource, 'package.txt'), 'utf8')).toBe('immutable-dep\n');
    expect(existsSync(path.join(depsSource, 'mutated.txt'))).toBe(false);
  });

  it('enforces --unshare-net socket denial and stripped credentials inside runVerifier', async () => {
    const dir = makeTempDir('goal-gen-bwrap-net-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);

    const server = net.createServer((socket) => {
      socket.end('HOST-SERVER-REACHABLE');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP port');

    const prevApiKey = process.env.ANTHROPIC_API_KEY;
    const prevGhToken = process.env.GH_TOKEN;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-must-not-leak';
    process.env.GH_TOKEN = 'ghp_must_not_leak';

    try {
      const adapter = new BwrapSandboxAdapter();
      const res = await adapter.runVerifier(
        { checkoutPath: checkout, roMounts: [] },
        {
          command: process.execPath,
          args: [
            '-e',
            `
const net = require('node:net');
const sock = net.connect(${address.port}, '127.0.0.1');
sock.setTimeout(2000);
sock.on('connect', () => {
  console.log(JSON.stringify({ connected: true }));
  sock.destroy();
  process.exit(0);
});
sock.on('error', (err) => {
  console.log(JSON.stringify({
    connected: false,
    errCode: err.code,
    anthropic: process.env.ANTHROPIC_API_KEY ?? null,
    ghToken: process.env.GH_TOKEN ?? null,
    home: process.env.HOME,
    tmpdir: process.env.TMPDIR,
  }));
  process.exit(0);
});
sock.on('timeout', () => {
  console.log(JSON.stringify({ connected: false, errCode: 'ETIMEDOUT' }));
  sock.destroy();
  process.exit(0);
});
`,
          ],
          cwd: checkout,
          timeoutMs: 10_000,
        },
      );

      expect(res.killReason).toBe('none');
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as {
        connected: boolean;
        errCode: string;
        anthropic: string | null;
        ghToken: string | null;
        home: string;
        tmpdir: string;
      };
      expect(parsed.connected).toBe(false);
      expect(parsed.errCode).toMatch(/ECONNREFUSED|ENETUNREACH|ETIMEDOUT/);
      expect(parsed.anthropic).toBeNull();
      expect(parsed.ghToken).toBeNull();
      expect(parsed.home).toBe('/tmp');
      expect(parsed.tmpdir).toBe('/tmp');
    } finally {
      if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevApiKey;
      if (prevGhToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGhToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('kills setsid() + SIG_IGN resistant grandchildren on timeout and AbortSignal cancellation (TBX-R7)', async () => {
    const dir = makeTempDir('goal-gen-bwrap-kill-');
    const checkout = path.join(dir, 'checkout');
    mkdirSync(checkout);
    const adapter = new BwrapSandboxAdapter({ sigkillGraceMs: 150, groupGoneTimeoutMs: 3_000 });

    const grandchildScript = path.join(checkout, 'grandchild.cjs');
    writeFileSync(
      grandchildScript,
      `
const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(process.argv[2], 'ready\\n');
setInterval(() => {}, 1000);
`,
      'utf8',
    );

    // 1. Timeout path (runWorker)
    const timeoutMarker = `goal-gen-timeout-grandchild-${randomUUID()}`;
    const timeoutReadyFile = path.join(checkout, 'timeout-ready.txt');
    const timeoutParentScript = `
const { spawn } = require('node:child_process');
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandchildScript)}, ${JSON.stringify(timeoutReadyFile)}, ${JSON.stringify(timeoutMarker)}], {
  detached: true,
  stdio: 'ignore',
});
child.unref();
setInterval(() => {}, 1000);
`;
    const timeoutPromise = adapter.runWorker(
      { checkoutPath: checkout, roMounts: [], authMode: 'subscription' },
      { command: process.execPath, args: ['-e', timeoutParentScript], cwd: checkout, timeoutMs: 500, sigkillGraceMs: 150 },
    );

    await waitForFile(timeoutReadyFile);
    const timeoutGrandchildPid = findHostPidByCmdlineMarker(timeoutMarker);
    expect(timeoutGrandchildPid).toBeTypeOf('number');

    const timeoutRes = await timeoutPromise;
    expect(timeoutRes.killReason).toBe('timeout');
    expect(timeoutRes.processGroupSurvived).not.toBe(true);
    expect(() => process.kill(timeoutGrandchildPid!, 0)).toThrow();
    expect(findHostPidByCmdlineMarker(timeoutMarker)).toBeUndefined();

    // 2. AbortSignal cancellation path (runVerifier)
    const cancelMarker = `goal-gen-cancel-grandchild-${randomUUID()}`;
    const cancelReadyFile = path.join(checkout, 'cancel-ready.txt');
    const cancelParentScript = `
const { spawn } = require('node:child_process');
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandchildScript)}, ${JSON.stringify(cancelReadyFile)}, ${JSON.stringify(cancelMarker)}], {
  detached: true,
  stdio: 'ignore',
});
child.unref();
setInterval(() => {}, 1000);
`;
    const ac = new AbortController();
    const cancelPromise = adapter.runVerifier(
      { checkoutPath: checkout, roMounts: [] },
      {
        command: process.execPath,
        args: ['-e', cancelParentScript],
        cwd: checkout,
        timeoutMs: 15_000,
        sigkillGraceMs: 150,
        signal: ac.signal,
      },
    );

    await waitForFile(cancelReadyFile);
    const cancelGrandchildPid = findHostPidByCmdlineMarker(cancelMarker);
    expect(cancelGrandchildPid).toBeTypeOf('number');

    ac.abort();
    const cancelRes = await cancelPromise;
    expect(cancelRes.killReason).toBe('cancel');
    expect(cancelRes.processGroupSurvived).not.toBe(true);
    expect(() => process.kill(cancelGrandchildPid!, 0)).toThrow();
    expect(findHostPidByCmdlineMarker(cancelMarker)).toBeUndefined();
  });

  it('stages homeSeedFiles into isolated sandboxHome without touching host HOME', async () => {
    const dir = makeTempDir('goal-gen-bwrap-homeseed-');
    const checkout = path.join(dir, 'checkout');
    const seedSrc = path.join(dir, 'seed-creds.json');
    mkdirSync(checkout);
    writeFileSync(seedSrc, '{"seeded":true}', 'utf8');

    const adapter = new BwrapSandboxAdapter();
    const res = await adapter.runWorker(
      {
        checkoutPath: checkout,
        roMounts: [],
        authMode: 'subscription',
        sandboxHome: '/home/sandbox',
        homeSeedFiles: [{ source: seedSrc, relativeTarget: '.claude/.credentials.json', mode: 0o600 }],
      },
      {
        command: process.execPath,
        args: [
          '-e',
          `
const fs = require('node:fs');
const p = '/home/sandbox/.claude/.credentials.json';
const val = fs.readFileSync(p, 'utf8');
fs.writeFileSync('/home/sandbox/.claude/session.txt', 'ephemeral');
console.log(JSON.stringify({ val, sessionExists: fs.existsSync('/home/sandbox/.claude/session.txt') }));
`,
        ],
        cwd: checkout,
        timeoutMs: 10_000,
      },
    );

    expect(res.killReason).toBe('none');
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      val: '{"seeded":true}',
      sessionExists: true,
    });
  });
});
