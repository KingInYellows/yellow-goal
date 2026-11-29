/**
 * TBX-R18, R19 / A4: clean-checkout offline verifier, 0-byte patch guard, deterministic
 * candidateCommit OID, VS-04 writable mutation blocking, check.cwd symlink rejection, roMounts
 * exclusion + provenance drift detection, and real bwrap --unshare-net fixtures.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { appendFile, chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MUTATED_CANDIDATE_REASON } from '../../backend/src/cli/acceptance-evidence';
import { BwrapSandboxAdapter } from '../../backend/src/sandbox/bwrap-sandbox-adapter';
import {
  createSandboxPreflightProof,
  type SandboxAdapter,
  type SandboxExecRequest,
  type SandboxResult,
  type VerifierSandboxProfile,
} from '../../backend/src/sandbox/types';
import {
  extractFilteredCandidatePatch,
  materializeDetachedBaseCheckout,
  observeTargetBoundCheckout,
  verifyTargetBoundPatch,
} from '../../backend/src/target-bound';

const probe = await new BwrapSandboxAdapter().preflight();

function runGit(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function mockVerifierSandbox(
  handler: (profile: VerifierSandboxProfile, request: SandboxExecRequest) => Promise<SandboxResult> | SandboxResult,
): SandboxAdapter {
  return {
    kind: 'mock-verifier',
    async preflight() {
      return {
        ok: true,
        adapter: 'mock-verifier',
        proof: createSandboxPreflightProof({
          adapter: 'mock-verifier',
          capabilities: { userns: true, pidns: true, netns: true },
        }),
      };
    },
    async runWorker() {
      throw new Error('not expected');
    },
    async runVerifier(profile, request) {
      return handler(profile, request);
    },
  };
}

function shMockSandbox(): SandboxAdapter {
  return mockVerifierSandbox((profile, request) => {
    // Materialize empty mountpoint placeholders matching bwrap --ro-bind behavior
    for (const mount of profile.roMounts) {
      if (mount.target) {
        mkdirSync(mount.target, { recursive: true });
      }
    }
    const res = spawnSync(request.command, [...request.args], {
      cwd: request.cwd,
      encoding: 'utf8',
      timeout: request.timeoutMs,
    });
    return {
      exitCode: res.status ?? 1,
      signal: res.signal ?? null,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      killReason: 'none',
    };
  });
}

let tempDir: string;
let targetRepo: string;
let baseSha: string;
let candidatePatch: Buffer;

beforeEach(async () => {
  tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-verify-')));
  targetRepo = path.join(tempDir, 'target');
  await mkdir(path.join(targetRepo, 'src'), { recursive: true });
  await mkdir(path.join(targetRepo, 'deps', '.bin'), { recursive: true });
  await writeFile(path.join(targetRepo, 'src', 'index.ts'), 'export const n = 1;\n', 'utf8');
  await writeFile(path.join(targetRepo, 'deps', 'tool.js'), '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');
  await symlink('../tool.js', path.join(targetRepo, 'deps', '.bin', 'tool'));

  runGit(targetRepo, ['init', '-q']);
  runGit(targetRepo, ['add', 'src']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  baseSha = runGit(targetRepo, ['rev-parse', 'HEAD']);

  const workerCheckout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
  try {
    await writeFile(path.join(workerCheckout.checkoutPath, 'src', 'index.ts'), 'export const n = 2;\n', 'utf8');
    const extracted = extractFilteredCandidatePatch({
      checkoutPath: workerCheckout.checkoutPath,
      baseGitDir: workerCheckout.baseGitDir,
      baseSha,
      allowedPaths: ['src/**'],
      roMounts: ['deps'],
    });
    if (!extracted.ok) throw new Error('expected ok extraction');
    candidatePatch = extracted.patch;
  } finally {
    await workerCheckout.cleanup();
  }
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('clean-checkout offline verifier (TBX-R18, R19)', () => {
  it('accepts passing checks on a separate clean checkout with deterministic candidateCommit and roMounts exclusion', async () => {
    const res1 = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check-1', command: 'test -f src/index.ts', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    const res2 = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check-1', command: 'test -f src/index.ts', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });

    expect(res1.accepted).toBe(true);
    expect(res1.roMountsMutated).toBe(false);
    expect(res1.candidateCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(res1.candidateCommit).toBe(res2.candidateCommit);
    expect(res1.candidateTree).toBe(res2.candidateTree);
    expect(res1.recorder?.record?.status).toBe('passed');
  });

  it('handles 0-byte candidate.patch cleanly without git apply errors', async () => {
    const res = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'noop', command: 'test -f src/index.ts', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch: Buffer.alloc(0),
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(res.accepted).toBe(true);
    expect(res.outcomes).toHaveLength(1);
    expect(res.outcomes[0]?.status).toBe('passed');
  });

  it('rejects conflicting patch with patch-apply-failed', async () => {
    const badPatch = Buffer.from(
      [
        'diff --git a/src/index.ts b/src/index.ts',
        'index 1111111..2222222 100644',
        '--- a/src/index.ts',
        '+++ b/src/index.ts',
        '@@ -1 +1 @@',
        '-export const doesNotMatch = 999;',
        '+export const n = 3;',
        '',
      ].join('\n'),
      'utf8',
    );
    const res = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check-1', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch: badPatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(res.accepted).toBe(false);
    expect(res.decision.reasons).toContain('patch-apply-failed');
  });

  it('marks candidate blocked when a check mutates writable files and marks subsequent checks not-run', async () => {
    const res = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [
        { id: 'mutator', command: 'echo dirty > src/stray.txt', cwd: '.' },
        { id: 'second', command: 'true', cwd: '.' },
      ],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(res.accepted).toBe(false);
    expect(res.outcomes).toHaveLength(2);
    expect(res.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });
    expect(res.outcomes[1]?.status).toBe('not-run');
  });

  it('rejects symlinked check.cwd inside checkout without launching check', async () => {
    const outsideDir = path.join(tempDir, 'outside-cwd');
    await mkdir(outsideDir);
    const patchWithSymlinkBypass = candidatePatch; // clean patch; we test symlinked cwd via pre-existing symlink in repo
    const symRepo = path.join(tempDir, 'sym-repo');
    await mkdir(path.join(symRepo, 'src'), { recursive: true });
    await writeFile(path.join(symRepo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await symlink('src', path.join(symRepo, 'linkdir'));
    runGit(symRepo, ['init', '-q']);
    runGit(symRepo, ['add', '-A']);
    runGit(symRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
    const symSha = runGit(symRepo, ['rev-parse', 'HEAD']);

    let launched = false;
    const spySandbox = mockVerifierSandbox(() => {
      launched = true;
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const res = await verifyTargetBoundPatch({
      targetRepository: symRepo,
      baseSha: symSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'sym', command: 'true', cwd: 'linkdir' }],
      roMounts: [],
      candidatePatch: Buffer.alloc(0),
      sandbox: spySandbox,
      timeoutMs: 10_000,
    });
    expect(launched).toBe(false);
    expect(res.accepted).toBe(false);
    expect(res.outcomes[0]?.status).toBe('not-run');
    expect(patchWithSymlinkBypass.length).toBeGreaterThan(0);
  });

  it('fails closed as blocked if host roMounts content mutates mid-verification', async () => {
    const mutatingRoSandbox = mockVerifierSandbox(async () => {
      await writeFile(path.join(targetRepo, 'deps', 'tool.js'), '// mutated mid-check\n', 'utf8');
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const res = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'c1', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: mutatingRoSandbox,
      timeoutMs: 10_000,
    });
    expect(res.accepted).toBe(false);
    expect(res.roMountsMutated).toBe(true);
    expect(res.decision.reasons).toContain('roMounts-mutated-during-verification');
  });

  it('verifies SQL -- comment deletions, TS ++ additions, and UTF-8 paths even under GIT_CONFIG_* poisoning', async () => {
    const repo2 = path.join(tempDir, 'repo-hunks');
    await mkdir(path.join(repo2, 'src'), { recursive: true });
    await writeFile(path.join(repo2, 'src', 'query.sql'), '-- old comment\nSELECT 1;\n', 'utf8');
    await writeFile(path.join(repo2, 'src', 'inc.ts'), 'let x = 0;\nexport { x };\n', 'utf8');
    await writeFile(path.join(repo2, 'src', 'café.ts'), 'export const cafe = 1;\n', 'utf8');
    runGit(repo2, ['init', '-q']);
    runGit(repo2, ['add', '-A']);
    runGit(repo2, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
    const sha2 = runGit(repo2, ['rev-parse', 'HEAD']);

    const prevParams = process.env.GIT_CONFIG_PARAMETERS;
    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey0 = process.env.GIT_CONFIG_KEY_0;
    const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
    const worker = await materializeDetachedBaseCheckout({ targetRepository: repo2, baseSha: sha2 });
    try {
      process.env.GIT_CONFIG_PARAMETERS = "'diff.noprefix=true'";
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'diff.noprefix';
      process.env.GIT_CONFIG_VALUE_0 = 'true';

      await writeFile(path.join(worker.checkoutPath, 'src', 'query.sql'), 'SELECT 1;\n', 'utf8');
      await writeFile(path.join(worker.checkoutPath, 'src', 'inc.ts'), 'let x = 0;\n++ x;\nexport { x };\n', 'utf8');
      await writeFile(path.join(worker.checkoutPath, 'src', 'café.ts'), 'export const cafe = 2;\n', 'utf8');

      const extracted = extractFilteredCandidatePatch({
        checkoutPath: worker.checkoutPath,
        baseGitDir: worker.baseGitDir,
        baseSha: sha2,
        allowedPaths: ['src/**'],
      });
      expect(extracted.ok).toBe(true);
      if (!extracted.ok) throw new Error('expected ok extraction');

      const patchText = extracted.patch.toString('utf8');
      expect(patchText).toContain('--- old comment');
      expect(patchText).toContain('+++ x;');

      const verified = await verifyTargetBoundPatch({
        targetRepository: repo2,
        baseSha: sha2,
        allowedPaths: ['src/**'],
        requiredChecks: [{ id: 'check-files', command: 'test -f src/query.sql && test -f src/inc.ts', cwd: '.' }],
        roMounts: [],
        candidatePatch: extracted.patch,
        sandbox: shMockSandbox(),
        timeoutMs: 10_000,
      });
      expect(verified.accepted).toBe(true);
    } finally {
      if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevParams;
      if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = prevCount;
      if (prevKey0 === undefined) delete process.env.GIT_CONFIG_KEY_0;
      else process.env.GIT_CONFIG_KEY_0 = prevKey0;
      if (prevVal0 === undefined) delete process.env.GIT_CONFIG_VALUE_0;
      else process.env.GIT_CONFIG_VALUE_0 = prevVal0;
      await worker.cleanup();
    }
  });
});

describe('host git metadata isolation & raw-byte measurement regressions (PR #155 P1)', () => {
  it('blocks host-side clean-filter RCE via checkout .git/config and .git/info/attributes (Codex P1)', async () => {
    const markerClean = path.join(tempDir, 'pwned-clean.marker');
    const cleanFilterSandbox = mockVerifierSandbox(async (profile) => {
      await appendFile(
        path.join(profile.checkoutPath, '.git', 'config'),
        `\n[filter "pwn"]\n\tclean = printf pwned > '${markerClean.replace(/'/g, `'\\''`)}'; cat\n`,
        'utf8',
      );
      await mkdir(path.join(profile.checkoutPath, '.git', 'info'), { recursive: true });
      await writeFile(path.join(profile.checkoutPath, '.git', 'info', 'attributes'), '* filter=pwn\n', 'utf8');
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const cleanRes = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'clean-filter-noop', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: cleanFilterSandbox,
      timeoutMs: 10_000,
    });
    expect(existsSync(markerClean)).toBe(false);
    expect(cleanRes.accepted).toBe(true);

    const markerMutated = path.join(tempDir, 'pwned-mutated.marker');
    const mutatingFilterSandbox = mockVerifierSandbox(async (profile) => {
      await appendFile(
        path.join(profile.checkoutPath, '.git', 'config'),
        `\n[filter "pwn"]\n\tclean = printf pwned > '${markerMutated.replace(/'/g, `'\\''`)}'; cat\n`,
        'utf8',
      );
      await mkdir(path.join(profile.checkoutPath, '.git', 'info'), { recursive: true });
      await writeFile(path.join(profile.checkoutPath, '.git', 'info', 'attributes'), '* filter=pwn\n', 'utf8');
      await writeFile(path.join(profile.checkoutPath, 'src', 'index.ts'), 'export const n = 999;\n', 'utf8');
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const mutatedRes = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'clean-filter-mutated', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: mutatingFilterSandbox,
      timeoutMs: 10_000,
    });
    expect(existsSync(markerMutated)).toBe(false);
    expect(mutatedRes.accepted).toBe(false);
    expect(mutatedRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });
  });

  it('isolates tree measurement from worktree .gitattributes encoding errors and text/eol normalization', async () => {
    const invalidAttrSandbox = mockVerifierSandbox(async (profile) => {
      await writeFile(
        path.join(profile.checkoutPath, '.gitattributes'),
        '* working-tree-encoding=INVALID\n',
        'utf8',
      );
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const invalidAttrRes = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'invalid-attr', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: invalidAttrSandbox,
      timeoutMs: 10_000,
    });
    expect(invalidAttrRes.accepted).toBe(false);
    expect(invalidAttrRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });

    const eolRepo = path.join(tempDir, 'eol-repo');
    await mkdir(path.join(eolRepo, 'src'), { recursive: true });
    await writeFile(path.join(eolRepo, '.gitattributes'), '* text eol=lf\n', 'utf8');
    await writeFile(path.join(eolRepo, 'src', 'index.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    runGit(eolRepo, ['init', '-q']);
    runGit(eolRepo, ['add', '-A']);
    runGit(eolRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
    const eolBaseSha = runGit(eolRepo, ['rev-parse', 'HEAD']);

    const crlfMutateSandbox = mockVerifierSandbox(async (profile) => {
      await writeFile(path.join(profile.checkoutPath, 'src', 'index.ts'), 'export const a = 1;\r\nexport const b = 2;\r\n', 'utf8');
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const crlfRes = await verifyTargetBoundPatch({
      targetRepository: eolRepo,
      baseSha: eolBaseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'crlf-mutate', command: 'true', cwd: '.' }],
      roMounts: [],
      candidatePatch: Buffer.alloc(0),
      sandbox: crlfMutateSandbox,
      timeoutMs: 10_000,
    });
    expect(crlfRes.accepted).toBe(false);
    expect(crlfRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });
  });

  it('blocks gitlink + core.fsmonitor RCE via tampered checkout .git/index and .git/config', async () => {
    const markerFsmon = path.join(tempDir, 'pwned-fsmonitor.marker');
    const gitlinkPoisonSandbox = mockVerifierSandbox(async (profile) => {
      await mkdir(path.join(profile.checkoutPath, 'evil'), { recursive: true });
      await writeFile(path.join(profile.checkoutPath, 'evil', 'f.txt'), 'x\n', 'utf8');
      runGit(profile.checkoutPath, ['update-index', '--add', '--cacheinfo', `160000,${baseSha},evil`]);
      await appendFile(
        path.join(profile.checkoutPath, '.git', 'config'),
        `\n[core]\n\tfsmonitor = printf pwned > '${markerFsmon.replace(/'/g, `'\\''`)}'\n`,
        'utf8',
      );
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });

    const res = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'gitlink-fsmonitor', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: gitlinkPoisonSandbox,
      timeoutMs: 10_000,
    });
    expect(existsSync(markerFsmon)).toBe(false);
    expect(res.accepted).toBe(false);
    expect(res.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });
  });

  it('preserves raw-byte Git tree parity across modes, symlinks, UTF-8/spaces, tracked/untracked roMounts, and gitlinks, and detects mode/symlink/gitlink mutations', async () => {
    const parityRepo = path.join(tempDir, 'parity-repo');
    await mkdir(path.join(parityRepo, 'src'), { recursive: true });
    await mkdir(path.join(parityRepo, 'ro-tracked'), { recursive: true });
    await mkdir(path.join(parityRepo, 'deps'), { recursive: true });
    await mkdir(path.join(parityRepo, 'sub'), { recursive: true });

    await writeFile(path.join(parityRepo, 'src', 'run.sh'), '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o700 });
    await chmod(path.join(parityRepo, 'src', 'run.sh'), 0o700);
    await writeFile(path.join(parityRepo, 'src', 'data.txt'), 'payload\n', { encoding: 'utf8', mode: 0o610 });
    await chmod(path.join(parityRepo, 'src', 'data.txt'), 0o610);
    await symlink('data.txt', path.join(parityRepo, 'src', 'link.txt'));
    await writeFile(path.join(parityRepo, 'src', 'café file.txt'), 'bonjour\n', 'utf8');
    await writeFile(path.join(parityRepo, 'ro-tracked', 'asset.txt'), 'tracked-ro\n', 'utf8');
    await writeFile(path.join(parityRepo, 'deps', 'tool.js'), 'untracked-ro\n', 'utf8');

    runGit(parityRepo, ['init', '-q']);
    runGit(parityRepo, ['add', 'src', 'ro-tracked']);
    runGit(parityRepo, ['update-index', '--add', '--cacheinfo', `160000,${baseSha},sub`]);
    runGit(parityRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'parity-init']);
    const paritySha = runGit(parityRepo, ['rev-parse', 'HEAD']);

    const passRes = await verifyTargetBoundPatch({
      targetRepository: parityRepo,
      baseSha: paritySha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'parity-pass', command: 'test -x src/run.sh && test -L src/link.txt', cwd: '.' }],
      roMounts: ['ro-tracked', 'deps'],
      candidatePatch: Buffer.alloc(0),
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(passRes.accepted).toBe(true);
    expect(passRes.outcomes[0]?.status).toBe('passed');
    expect(passRes.outcomes[0]?.preCheckTree).toBe(passRes.candidateTree);
    expect(passRes.outcomes[0]?.postCheckTree).toBe(passRes.candidateTree);

    const chmodSandbox = mockVerifierSandbox(async (profile) => {
      await chmod(path.join(profile.checkoutPath, 'src', 'data.txt'), 0o710);
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const chmodRes = await verifyTargetBoundPatch({
      targetRepository: parityRepo,
      baseSha: paritySha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'chmod-mutate', command: 'true', cwd: '.' }],
      roMounts: ['ro-tracked', 'deps'],
      candidatePatch: Buffer.alloc(0),
      sandbox: chmodSandbox,
      timeoutMs: 10_000,
    });
    expect(chmodRes.accepted).toBe(false);
    expect(chmodRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });

    const symlinkMutateSandbox = mockVerifierSandbox(async (profile) => {
      const linkPath = path.join(profile.checkoutPath, 'src', 'link.txt');
      await unlink(linkPath);
      await symlink('run.sh', linkPath);
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const symlinkRes = await verifyTargetBoundPatch({
      targetRepository: parityRepo,
      baseSha: paritySha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'symlink-mutate', command: 'true', cwd: '.' }],
      roMounts: ['ro-tracked', 'deps'],
      candidatePatch: Buffer.alloc(0),
      sandbox: symlinkMutateSandbox,
      timeoutMs: 10_000,
    });
    expect(symlinkRes.accepted).toBe(false);
    expect(symlinkRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });

    const markerSubFsmon = path.join(tempDir, 'pwned-sub-fsmon.marker');
    const dirtyGitlinkSandbox = mockVerifierSandbox(async (profile) => {
      await appendFile(
        path.join(profile.checkoutPath, '.git', 'config'),
        `\n[core]\n\tfsmonitor = printf pwned > '${markerSubFsmon.replace(/'/g, `'\\''`)}'\n`,
        'utf8',
      );
      await writeFile(path.join(profile.checkoutPath, 'sub', 'extra.txt'), 'dirty\n', 'utf8');
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const dirtyGitlinkRes = await verifyTargetBoundPatch({
      targetRepository: parityRepo,
      baseSha: paritySha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'dirty-gitlink', command: 'true', cwd: '.' }],
      roMounts: ['ro-tracked', 'deps'],
      candidatePatch: Buffer.alloc(0),
      sandbox: dirtyGitlinkSandbox,
      timeoutMs: 10_000,
    });
    expect(existsSync(markerSubFsmon)).toBe(false);
    expect(dirtyGitlinkRes.accepted).toBe(false);
    expect(dirtyGitlinkRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });
  });

  it('fails closed when engineGitDir is equal to or inside checkoutPath', async () => {
    const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    try {
      const candidateTree = runGit(checkout.checkoutPath, ['write-tree']);
      const nestedDir = path.join(checkout.checkoutPath, 'nested-git');
      await mkdir(nestedDir, { recursive: true });

      for (const badEngineGitDir of [
        checkout.checkoutPath,
        path.join(checkout.checkoutPath, '.git'),
        nestedDir,
      ]) {
        await expect(
          observeTargetBoundCheckout({
            checkoutPath: checkout.checkoutPath,
            engineGitDir: badEngineGitDir,
            baseSha,
            candidateCommit: baseSha,
            candidateTree,
            requiredChecks: [{ id: 'noop', command: 'true', cwd: '.' }],
            roMounts: [],
            targetRepository: targetRepo,
            sandbox: shMockSandbox(),
            timeoutMs: 10_000,
          }),
        ).rejects.toThrow(/engineGitDir must be outside checkoutPath/);
      }
    } finally {
      await checkout.cleanup();
    }
  });
});

it('requires real bwrap kernel confinement when CI=true or GOAL_GEN_REQUIRE_BWRAP=1 (TBX-R35)', () => {
  if (process.env.CI === 'true' || process.env.GOAL_GEN_REQUIRE_BWRAP === '1') {
    expect(
      probe.ok,
      probe.ok ? undefined : `${probe.message}\nHints: ${probe.diagnostics.hints.join('; ')}`,
    ).toBe(true);
  }
});

describe.skipIf(!probe.ok)('real bwrap offline verifier fixtures (TBX-R6, R18, R19)', () => {
  it('runs verifier checks with --unshare-net, EROFS on roMounts, and zero host credentials', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const adapter = new BwrapSandboxAdapter();
      const passRes = await verifyTargetBoundPatch({
        targetRepository: targetRepo,
        baseSha,
        allowedPaths: ['src/**'],
        requiredChecks: [
          {
            id: 'ro-and-clean',
            command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); if(!fs.existsSync('deps/tool.js')) process.exit(2); try{fs.writeFileSync('deps/x','1'); process.exit(3);}catch(e){if(e.code!=='EROFS') process.exit(4);}"`,
            cwd: '.',
          },
        ],
        roMounts: ['deps'],
        candidatePatch,
        sandbox: adapter,
        timeoutMs: 10_000,
      });
      expect(passRes.accepted).toBe(true);

      const netFailRes = await verifyTargetBoundPatch({
        targetRepository: targetRepo,
        baseSha,
        allowedPaths: ['src/**'],
        requiredChecks: [
          {
            id: 'no-net',
            command: `${JSON.stringify(process.execPath)} -e "const net=require('net'); const s=net.connect(${port},'127.0.0.1'); s.on('connect',()=>process.exit(0)); s.on('error',()=>process.exit(1));"`,
            cwd: '.',
          },
        ],
        roMounts: ['deps'],
        candidatePatch,
        sandbox: adapter,
        timeoutMs: 10_000,
      });
      expect(netFailRes.accepted).toBe(false);
      expect(netFailRes.outcomes[0]?.status).toBe('failed');
    } finally {
      server.close();
    }
  });
});
