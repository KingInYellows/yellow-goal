/**
 * TBX-R18, R19 / A4: clean-checkout offline verifier, 0-byte patch guard, deterministic
 * candidateCommit OID, VS-04 writable mutation blocking, check.cwd symlink rejection, roMounts
 * exclusion + provenance drift detection, and real bwrap --unshare-net fixtures.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const manifestHooks = vi.hoisted(() => ({
  afterValidateRoMounts: undefined as (() => void) | undefined,
}));

vi.mock('../../backend/src/target-bound/manifest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../backend/src/target-bound/manifest')>();
  return {
    ...actual,
    validateTargetBoundRoMounts: (targetRepository: string, roMounts: readonly string[]) => {
      actual.validateTargetBoundRoMounts(targetRepository, roMounts);
      manifestHooks.afterValidateRoMounts?.();
    },
  };
});
import { MUTATED_CANDIDATE_REASON } from '../../backend/src/cli/acceptance-evidence';
import { RunApprovalError } from '../../backend/src/cli/errors';
import { BwrapSandboxAdapter } from '../../backend/src/sandbox/bwrap-sandbox-adapter';
import {
  createSandboxPreflightProof,
  type SandboxAdapter,
  type SandboxExecRequest,
  type SandboxResult,
  type VerifierSandboxProfile,
} from '../../backend/src/sandbox/types';
import {
  buildTargetBoundRecorderFixture,
  computeRoMountsProvenanceDigest,
  createDeterministicCandidateCommit,
  extractFilteredCandidatePatch,
  invokeTargetBoundRecorder,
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
  manifestHooks.afterValidateRoMounts = undefined;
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
  manifestHooks.afterValidateRoMounts = undefined;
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

  it('rejects escaping symlinks inside roMounts contents while allowing internal relative symlinks (TBX-R19)', async () => {
    // Baseline deps/.bin/tool -> ../tool.js is an internal relative symlink and must succeed
    expect(() => computeRoMountsProvenanceDigest(targetRepo, ['deps'])).not.toThrow();

    // Relative escaping symlink inside deps -> RO_MOUNT_INVALID
    await symlink('../../outside.txt', path.join(targetRepo, 'deps', 'escape-rel'));
    expect(() => computeRoMountsProvenanceDigest(targetRepo, ['deps'])).toThrow(RunApprovalError);
    try {
      computeRoMountsProvenanceDigest(targetRepo, ['deps']);
    } catch (err) {
      expect(err).toBeInstanceOf(RunApprovalError);
      expect((err as RunApprovalError).code).toBe('RO_MOUNT_INVALID');
    }
    await unlink(path.join(targetRepo, 'deps', 'escape-rel'));

    // Absolute escaping symlink inside deps -> RO_MOUNT_INVALID
    await symlink('/etc/passwd', path.join(targetRepo, 'deps', 'escape-abs'));
    try {
      computeRoMountsProvenanceDigest(targetRepo, ['deps']);
      throw new Error('expected RO_MOUNT_INVALID');
    } catch (err) {
      expect(err).toBeInstanceOf(RunApprovalError);
      expect((err as RunApprovalError).code).toBe('RO_MOUNT_INVALID');
    }
  });

  it('converts TOCTOU disappearance of a validated roMount directory to RunApprovalError RO_MOUNT_INVALID (cubic P2)', async () => {
    const toctouRepo = path.join(tempDir, 'toctou-ro-repo');
    await mkdir(path.join(toctouRepo, 'deps'), { recursive: true });
    await writeFile(path.join(toctouRepo, 'deps', 'tool.js'), 'console.log("ok");\n', 'utf8');

    const depsDir = path.join(toctouRepo, 'deps');
    manifestHooks.afterValidateRoMounts = () => {
      rmSync(depsDir, { recursive: true, force: true });
    };

    let caught: unknown;
    try {
      computeRoMountsProvenanceDigest(toctouRepo, ['deps']);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RunApprovalError);
    expect((caught as RunApprovalError).code).toBe('RO_MOUNT_INVALID');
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

  it('fails closed on symlinked engineGitDir inside checkoutPath, external symlink engineGitDir, and external symlink ancestor pointing inside checkoutPath', async () => {
    const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    try {
      const candidateTree = runGit(checkout.checkoutPath, ['write-tree']);
      const insideSymlink = path.join(checkout.checkoutPath, 'sym-git');
      await symlink(checkout.baseGitDir, insideSymlink);

      await expect(
        observeTargetBoundCheckout({
          checkoutPath: checkout.checkoutPath,
          engineGitDir: insideSymlink,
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

      const externalSymlink = path.join(tempDir, 'sym-base.git');
      await symlink(checkout.baseGitDir, externalSymlink);

      await expect(
        observeTargetBoundCheckout({
          checkoutPath: checkout.checkoutPath,
          engineGitDir: externalSymlink,
          baseSha,
          candidateCommit: baseSha,
          candidateTree,
          requiredChecks: [{ id: 'noop', command: 'true', cwd: '.' }],
          roMounts: [],
          targetRepository: targetRepo,
          sandbox: shMockSandbox(),
          timeoutMs: 10_000,
        }),
      ).rejects.toThrow(/engineGitDir must not be a symlink/);

      const innerGitDir = path.join(checkout.checkoutPath, 'inner-git');
      await mkdir(innerGitDir, { recursive: true });
      const externalParentSymlink = path.join(tempDir, 'sym-parent');
      await symlink(checkout.checkoutPath, externalParentSymlink);

      await expect(
        observeTargetBoundCheckout({
          checkoutPath: checkout.checkoutPath,
          engineGitDir: path.join(externalParentSymlink, 'inner-git'),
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
    } finally {
      await checkout.cleanup();
    }
  });

  it('fails closed on pre-existing symlinked checkout/.git (both with and without engineGitDir) and check-time .git symlink swap or removal', async () => {
    const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    try {
      const candidateTree = runGit(checkout.checkoutPath, ['write-tree']);
      const extGitDir = path.join(tempDir, 'ext.git');
      await rename(path.join(checkout.checkoutPath, '.git'), extGitDir);
      await symlink(extGitDir, path.join(checkout.checkoutPath, '.git'));

      const markerRce = path.join(tempDir, 'ext-git-followed.marker');
      await appendFile(
        path.join(extGitDir, 'config'),
        `\n[core]\n\tfsmonitor = printf pwned > '${markerRce.replace(/'/g, `'\\''`)}'\n`,
        'utf8',
      );

      let launched = false;
      const spySandbox = mockVerifierSandbox(() => {
        launched = true;
        return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
      });

      const withEngine = await observeTargetBoundCheckout({
        checkoutPath: checkout.checkoutPath,
        engineGitDir: checkout.baseGitDir,
        baseSha,
        candidateCommit: baseSha,
        candidateTree,
        requiredChecks: [{ id: 'noop', command: 'true', cwd: '.' }],
        roMounts: [],
        targetRepository: targetRepo,
        sandbox: spySandbox,
        timeoutMs: 10_000,
      });
      expect(launched).toBe(false);
      expect(withEngine.checks).toEqual([]);
      expect(withEngine.faults[0]?.code).toBe('ESCAPING_SYMLINK');
      expect(existsSync(markerRce)).toBe(false);

      const withoutEngine = await observeTargetBoundCheckout({
        checkoutPath: checkout.checkoutPath,
        baseSha,
        candidateCommit: baseSha,
        candidateTree,
        requiredChecks: [{ id: 'noop', command: 'true', cwd: '.' }],
        roMounts: [],
        targetRepository: targetRepo,
        sandbox: spySandbox,
        timeoutMs: 10_000,
      });
      expect(launched).toBe(false);
      expect(withoutEngine.checks).toEqual([]);
      expect(withoutEngine.faults[0]?.code).toBe('ESCAPING_SYMLINK');
      expect(existsSync(markerRce)).toBe(false);
    } finally {
      await checkout.cleanup();
    }

    const swapDotGitSandbox = mockVerifierSandbox(async (profile) => {
      await rm(path.join(profile.checkoutPath, '.git'), { recursive: true, force: true });
      await symlink('/etc', path.join(profile.checkoutPath, '.git'));
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const swapRes = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'swap-git-symlink', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: swapDotGitSandbox,
      timeoutMs: 10_000,
    });
    expect(swapRes.accepted).toBe(false);
    expect(swapRes.outcomes[0]).toMatchObject({
      status: 'blocked',
      reason: MUTATED_CANDIDATE_REASON,
      postCheckTree: undefined,
    });

    const deleteDotGitSandbox = mockVerifierSandbox(async (profile) => {
      await rm(path.join(profile.checkoutPath, '.git'), { recursive: true, force: true });
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const delRes = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'delete-git', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: deleteDotGitSandbox,
      timeoutMs: 10_000,
    });
    expect(delRes.accepted).toBe(false);
    expect(delRes.outcomes[0]).toMatchObject({
      status: 'blocked',
      reason: MUTATED_CANDIDATE_REASON,
      postCheckTree: undefined,
    });
  });

  it('detects and rejects chained escaping symlinks and symlink loops while permitting contained chained symlinks', async () => {
    const chainRepo = path.join(tempDir, 'chain-repo');
    await mkdir(path.join(chainRepo, 'src'), { recursive: true });
    await writeFile(path.join(chainRepo, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    await symlink('..', path.join(chainRepo, 'src', 'up'));
    await symlink('up/..', path.join(chainRepo, 'src', 'chain'));
    runGit(chainRepo, ['init', '-q']);
    runGit(chainRepo, ['add', '-A']);
    runGit(chainRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'chain-init']);
    const chainSha = runGit(chainRepo, ['rev-parse', 'HEAD']);

    const chainRes = await verifyTargetBoundPatch({
      targetRepository: chainRepo,
      baseSha: chainSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'chain', command: 'true', cwd: '.' }],
      roMounts: [],
      candidatePatch: Buffer.alloc(0),
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(chainRes.accepted).toBe(false);
    expect(chainRes.decision.reasons.some((r) => r.includes('ESCAPING_SYMLINK') && r.includes('src/chain'))).toBe(true);

    const checkTimeChainSandbox = mockVerifierSandbox(async (profile) => {
      await symlink('..', path.join(profile.checkoutPath, 'src', 'up'));
      await symlink('up/..', path.join(profile.checkoutPath, 'src', 'chain'));
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const checkTimeChainRes = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check-time-chain', command: 'true', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: checkTimeChainSandbox,
      timeoutMs: 10_000,
    });
    expect(checkTimeChainRes.accepted).toBe(false);
    expect(checkTimeChainRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });

    const loopRepo = path.join(tempDir, 'loop-repo');
    await mkdir(path.join(loopRepo, 'src'), { recursive: true });
    await writeFile(path.join(loopRepo, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    await symlink('loop2', path.join(loopRepo, 'src', 'loop1'));
    await symlink('loop1', path.join(loopRepo, 'src', 'loop2'));
    runGit(loopRepo, ['init', '-q']);
    runGit(loopRepo, ['add', '-A']);
    runGit(loopRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'loop-init']);
    const loopSha = runGit(loopRepo, ['rev-parse', 'HEAD']);

    const loopRes = await verifyTargetBoundPatch({
      targetRepository: loopRepo,
      baseSha: loopSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'loop', command: 'true', cwd: '.' }],
      roMounts: [],
      candidatePatch: Buffer.alloc(0),
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(loopRes.accepted).toBe(false);
    expect(loopRes.decision.reasons.some((r) => r.includes('ESCAPING_SYMLINK'))).toBe(true);

    const safeChainRepo = path.join(tempDir, 'safe-chain-repo');
    await mkdir(path.join(safeChainRepo, 'src'), { recursive: true });
    await writeFile(path.join(safeChainRepo, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    await symlink('.', path.join(safeChainRepo, 'src', 'dirlink'));
    await symlink('dirlink/index.ts', path.join(safeChainRepo, 'src', 'ok'));
    runGit(safeChainRepo, ['init', '-q']);
    runGit(safeChainRepo, ['add', '-A']);
    runGit(safeChainRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'safe-chain']);
    const safeChainSha = runGit(safeChainRepo, ['rev-parse', 'HEAD']);

    const safeRes = await verifyTargetBoundPatch({
      targetRepository: safeChainRepo,
      baseSha: safeChainSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'safe-chain', command: 'test -f src/ok', cwd: '.' }],
      roMounts: [],
      candidatePatch: Buffer.alloc(0),
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(safeRes.accepted).toBe(true);
  });
});

describe('PR #155 Codex review regressions (roMounts masking, gitattributes raw-byte parity, trailing-space paths)', () => {
  it('rejects fail-closed when roMounts overlaps changed candidate path (descendant, exact, parent conflict, and direct observer)', async () => {
    const roRepo = path.join(tempDir, 'ro-overlap-repo');
    await mkdir(path.join(roRepo, 'src', 'sub'), { recursive: true });
    await writeFile(path.join(roRepo, 'src', 'value.txt'), 'good\n', 'utf8');
    await writeFile(path.join(roRepo, 'src', 'sibling.txt'), 'sibling-v1\n', 'utf8');
    await writeFile(path.join(roRepo, 'src', 'sub', 'dep.txt'), 'dep-good\n', 'utf8');
    runGit(roRepo, ['init', '-q']);
    runGit(roRepo, ['add', '-A']);
    runGit(roRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
    const roSha = runGit(roRepo, ['rev-parse', 'HEAD']);

    // Extract a patch changing src/value.txt from 'good' to 'bad'
    let badValuePatch: Buffer;
    {
      const w = await materializeDetachedBaseCheckout({ targetRepository: roRepo, baseSha: roSha });
      try {
        await writeFile(path.join(w.checkoutPath, 'src', 'value.txt'), 'bad\n', 'utf8');
        const ext = extractFilteredCandidatePatch({
          checkoutPath: w.checkoutPath,
          baseGitDir: w.baseGitDir,
          baseSha: roSha,
          allowedPaths: ['src/**'],
        });
        if (!ext.ok) throw new Error('extract failed');
        badValuePatch = ext.patch;
      } finally {
        await w.cleanup();
      }
    }

    // Mock sandbox modeling bwrap --ro-bind masking mount.target with mount.source during checks
    let launched = false;
    const mountModelingSandbox = mockVerifierSandbox(async (profile, request) => {
      launched = true;
      const backups: Array<{ target: string; orig: Buffer }> = [];
      for (const mount of profile.roMounts) {
        if (!mount.target) continue;
        const orig = await readFile(mount.target).catch(() => null);
        if (orig !== null) backups.push({ target: mount.target, orig });
        await cp(mount.source, mount.target, { recursive: true, force: true });
      }
      try {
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
      } finally {
        for (const b of backups) {
          await writeFile(b.target, b.orig);
        }
      }
    });

    // (1) Descendant under roMount (`roMounts: ['src']`, candidate changes `src/value.txt`)
    const descendantRes = await verifyTargetBoundPatch({
      targetRepository: roRepo,
      baseSha: roSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'requires-good', command: 'grep -qx good src/value.txt', cwd: '.' }],
      roMounts: ['src'],
      candidatePatch: badValuePatch,
      sandbox: mountModelingSandbox,
      timeoutMs: 10_000,
    });
    expect(launched).toBe(false);
    expect(descendantRes.accepted).toBe(false);
    expect(descendantRes.decision.reasons).toContain('ro-mount-masked-candidate-path:src/value.txt');

    // (2) Exact match (`roMounts: ['src/value.txt']`, candidate changes `src/value.txt`)
    const exactRes = await verifyTargetBoundPatch({
      targetRepository: roRepo,
      baseSha: roSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'requires-good', command: 'grep -qx good src/value.txt', cwd: '.' }],
      roMounts: ['src/value.txt'],
      candidatePatch: badValuePatch,
      sandbox: mountModelingSandbox,
      timeoutMs: 10_000,
    });
    expect(launched).toBe(false);
    expect(exactRes.accepted).toBe(false);
    expect(exactRes.decision.reasons).toContain('ro-mount-masked-candidate-path:src/value.txt');

    // (3) Parent directory / file conflict (`roMounts: ['src/sub/dep.txt']`, candidate replaces `src/sub` with a file)
    let parentConflictPatch: Buffer;
    {
      const w = await materializeDetachedBaseCheckout({ targetRepository: roRepo, baseSha: roSha });
      try {
        await rm(path.join(w.checkoutPath, 'src', 'sub'), { recursive: true, force: true });
        await writeFile(path.join(w.checkoutPath, 'src', 'sub'), 'file-replacing-dir\n', 'utf8');
        runGit(w.checkoutPath, ['add', '-A']);
        const diffOut = spawnSync('git', ['-C', w.checkoutPath, 'diff', '--cached', '--binary', roSha]);
        if (diffOut.status !== 0) throw new Error('git diff failed');
        parentConflictPatch = diffOut.stdout;
      } finally {
        await w.cleanup();
      }
    }
    const parentRes = await verifyTargetBoundPatch({
      targetRepository: roRepo,
      baseSha: roSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check', command: 'true', cwd: '.' }],
      roMounts: ['src/sub/dep.txt'],
      candidatePatch: parentConflictPatch,
      sandbox: mountModelingSandbox,
      timeoutMs: 10_000,
    });
    expect(launched).toBe(false);
    expect(parentRes.accepted).toBe(false);
    expect(parentRes.decision.reasons.some((r) => r.startsWith('ro-mount-masked-candidate-path:'))).toBe(true);

    // (4) Direct observeTargetBoundCheckout with candidateCommit changing file under roMounts
    {
      const c = await materializeDetachedBaseCheckout({
        targetRepository: roRepo,
        baseSha: roSha,
        seedPatch: badValuePatch,
      });
      try {
        const treeSha = runGit(c.checkoutPath, ['write-tree']);
        const commitSha = createDeterministicCandidateCommit(c.checkoutPath, treeSha, roSha);
        runGit(c.checkoutPath, ['update-ref', '--no-deref', 'HEAD', commitSha]);
        const obs = await observeTargetBoundCheckout({
          checkoutPath: c.checkoutPath,
          baseSha: roSha,
          candidateCommit: commitSha,
          candidateTree: treeSha,
          requiredChecks: [{ id: 'requires-good', command: 'grep -qx good src/value.txt', cwd: '.' }],
          roMounts: ['src'],
          targetRepository: roRepo,
          sandbox: mountModelingSandbox,
          timeoutMs: 10_000,
        });
        expect(launched).toBe(false);
        expect(obs.checks).toEqual([]);
        expect(obs.faults[0]?.code).toBe('RO_MOUNT_MASKED_CHANGE');
      } finally {
        await c.cleanup();
      }
    }

    // (5) Non-overlapping sibling file (`roMounts: ['src/sub']`, candidate changes `src/sibling.txt`) still succeeds
    let siblingPatch: Buffer;
    {
      const w = await materializeDetachedBaseCheckout({ targetRepository: roRepo, baseSha: roSha });
      try {
        await writeFile(path.join(w.checkoutPath, 'src', 'sibling.txt'), 'sibling-v2\n', 'utf8');
        const ext = extractFilteredCandidatePatch({
          checkoutPath: w.checkoutPath,
          baseGitDir: w.baseGitDir,
          baseSha: roSha,
          allowedPaths: ['src/**'],
        });
        if (!ext.ok) throw new Error('extract failed');
        siblingPatch = ext.patch;
      } finally {
        await w.cleanup();
      }
    }
    const siblingRes = await verifyTargetBoundPatch({
      targetRepository: roRepo,
      baseSha: roSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check-sibling', command: 'grep -qx sibling-v2 src/sibling.txt', cwd: '.' }],
      roMounts: ['src/sub'],
      candidatePatch: siblingPatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(siblingRes.accepted).toBe(true);
    expect(siblingRes.outcomes[0]?.status).toBe('passed');
  });

  it('materializes exact raw blob bytes for .gitattributes eol=crlf, ident, and working-tree-encoding on 0-byte and edited patches', async () => {
    const attrRepo = path.join(tempDir, 'attr-crlf-repo');
    await mkdir(path.join(attrRepo, 'src'), { recursive: true });
    await writeFile(
      path.join(attrRepo, '.gitattributes'),
      '*.txt text eol=crlf ident\n*.enc working-tree-encoding=UTF-16LE\n',
      'utf8',
    );
    await writeFile(path.join(attrRepo, 'src', 'note.txt'), 'line1\n$Id$\n', 'utf8');
    await writeFile(path.join(attrRepo, 'src', 'msg.enc'), Buffer.from('encoded-raw\n', 'utf16le'));

    runGit(attrRepo, ['init', '-q']);
    runGit(attrRepo, ['add', '-A']);
    runGit(attrRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'attr-init']);
    const attrSha = runGit(attrRepo, ['rev-parse', 'HEAD']);

    // 0-byte patch must pass preCheckTree === candidateTree and expose exact LF raw bytes to checks
    const zeroRes = await verifyTargetBoundPatch({
      targetRepository: attrRepo,
      baseSha: attrSha,
      allowedPaths: ['src/**'],
      requiredChecks: [
        {
          id: 'raw-lf-check',
          command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); const a=fs.readFileSync('src/note.txt','utf8'); const b=fs.readFileSync('src/msg.enc','utf8'); if(a!=='line1\\n\\x24Id\\x24\\n'||b!=='encoded-raw\\n') process.exit(2);"`,
          cwd: '.',
        },
      ],
      roMounts: [],
      candidatePatch: Buffer.alloc(0),
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(zeroRes.accepted).toBe(true);
    expect(zeroRes.outcomes[0]?.status).toBe('passed');
    expect(zeroRes.outcomes[0]?.preCheckTree).toBe(zeroRes.candidateTree);
    expect(zeroRes.outcomes[0]?.postCheckTree).toBe(zeroRes.candidateTree);

    // Non-empty patch editing src/note.txt with LF bytes also passes preCheckTree === candidateTree
    let attrPatch: Buffer;
    {
      const w = await materializeDetachedBaseCheckout({ targetRepository: attrRepo, baseSha: attrSha });
      try {
        await writeFile(path.join(w.checkoutPath, 'src', 'note.txt'), 'line1\nline2\n', 'utf8');
        const ext = extractFilteredCandidatePatch({
          checkoutPath: w.checkoutPath,
          baseGitDir: w.baseGitDir,
          baseSha: attrSha,
          allowedPaths: ['src/**'],
        });
        if (!ext.ok) throw new Error('extract failed');
        attrPatch = ext.patch;
      } finally {
        await w.cleanup();
      }
    }
    const editRes = await verifyTargetBoundPatch({
      targetRepository: attrRepo,
      baseSha: attrSha,
      allowedPaths: ['src/**'],
      requiredChecks: [
        {
          id: 'edited-lf-check',
          command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); if(fs.readFileSync('src/note.txt','utf8')!=='line1\\nline2\\n') process.exit(2);"`,
          cwd: '.',
        },
      ],
      roMounts: [],
      candidatePatch: attrPatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(editRes.accepted).toBe(true);
    expect(editRes.outcomes[0]?.preCheckTree).toBe(editRes.candidateTree);

    // Check mutating src/note.txt to CRLF must still be caught as blocked
    const mutateToCrlfSandbox = mockVerifierSandbox(async (profile) => {
      await writeFile(path.join(profile.checkoutPath, 'src', 'note.txt'), 'line1\r\nline2\r\n', 'utf8');
      return { exitCode: 0, signal: null, stdout: '', stderr: '', killReason: 'none' };
    });
    const mutRes = await verifyTargetBoundPatch({
      targetRepository: attrRepo,
      baseSha: attrSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'crlf-mutate', command: 'true', cwd: '.' }],
      roMounts: [],
      candidatePatch: attrPatch,
      sandbox: mutateToCrlfSandbox,
      timeoutMs: 10_000,
    });
    expect(mutRes.accepted).toBe(false);
    expect(mutRes.outcomes[0]).toMatchObject({ status: 'blocked', reason: MUTATED_CANDIDATE_REASON });
  });

  it('verifies modification and deletion of tracked filenames with trailing/leading whitespace end-to-end', async () => {
    const wsRepo = path.join(tempDir, 'ws-verify-repo');
    await mkdir(path.join(wsRepo, 'src'), { recursive: true });
    await writeFile(path.join(wsRepo, 'src', 'trailing space.txt '), 'old-trailing\n', 'utf8');
    await writeFile(path.join(wsRepo, 'src', ' leading.txt'), 'old-leading\n', 'utf8');
    runGit(wsRepo, ['init', '-q']);
    runGit(wsRepo, ['add', '-A']);
    runGit(wsRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'ws-init']);
    const wsSha = runGit(wsRepo, ['rev-parse', 'HEAD']);

    let wsPatch: Buffer;
    {
      const w = await materializeDetachedBaseCheckout({ targetRepository: wsRepo, baseSha: wsSha });
      try {
        await rm(path.join(w.checkoutPath, 'src', 'trailing space.txt '));
        await writeFile(path.join(w.checkoutPath, 'src', ' leading.txt'), 'new-leading\n', 'utf8');
        const ext = extractFilteredCandidatePatch({
          checkoutPath: w.checkoutPath,
          baseGitDir: w.baseGitDir,
          baseSha: wsSha,
          allowedPaths: ['src/**'],
        });
        expect(ext.ok).toBe(true);
        if (!ext.ok) throw new Error('extract failed');
        expect(ext.changedAllowedPaths).toEqual(['src/ leading.txt', 'src/trailing space.txt ']);
        wsPatch = ext.patch;
      } finally {
        await w.cleanup();
      }
    }

    const res = await verifyTargetBoundPatch({
      targetRepository: wsRepo,
      baseSha: wsSha,
      allowedPaths: ['src/**'],
      requiredChecks: [
        {
          id: 'ws-check',
          command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); if(fs.existsSync('src/trailing space.txt ')) process.exit(2); if(fs.readFileSync('src/ leading.txt','utf8')!=='new-leading\\n') process.exit(3);"`,
          cwd: '.',
        },
      ],
      roMounts: [],
      candidatePatch: wsPatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(res.accepted).toBe(true);
    expect(res.outcomes[0]?.status).toBe('passed');
  });

  it('excludes dot commands and non-executable shell tokens from recorder sentinel creation (Codex P2)', async () => {
    const candidateTree = runGit(targetRepo, ['rev-parse', `${baseSha}^{tree}`]);
    const requiredChecks = [
      { id: 'dot-builtin', command: '. env.sh; npm test', cwd: '.' },
      { id: 'dotdot-token', command: '.. ignored', cwd: '.' },
      { id: 'colon-builtin', command: ': ; npm test', cwd: '.' },
      { id: 'env-prefix', command: 'FOO=bar npm test', cwd: '.' },
      { id: 'source-builtin', command: 'source env.sh; npm test', cwd: '.' },
      { id: 'export-builtin', command: 'export FOO=1; npm test', cwd: '.' },
      { id: 'hidden-bin', command: '.hidden-tool --check', cwd: '.' },
    ];
    const fixture = buildTargetBoundRecorderFixture({
      baseSha,
      candidateCommit: baseSha,
      candidateTree,
      requiredChecks,
      outcomes: requiredChecks.map((check) => ({
        id: check.id,
        command: check.command,
        cwd: check.cwd,
        status: 'passed' as const,
        preCheckTree: candidateTree,
        postCheckTree: candidateTree,
        exitStatus: 0,
      })),
    });

    const directRes = await invokeTargetBoundRecorder(fixture);
    expect(directRes.exit).toBe(0);
    expect(directRes.record?.status).toBe('passed');

    const pathDir = path.join(tempDir, 'dot-bin');
    await mkdir(pathDir, { recursive: true });
    await writeFile(path.join(pathDir, 'env.sh'), 'FROM_ENV_SH=ok\n', 'utf8');

    const pathSandbox = mockVerifierSandbox((profile, request) => {
      for (const mount of profile.roMounts) {
        if (mount.target) {
          mkdirSync(mount.target, { recursive: true });
        }
      }
      const res = spawnSync(request.command, [...request.args], {
        cwd: request.cwd,
        env: { ...process.env, PATH: `${pathDir}${path.delimiter}${process.env.PATH ?? ''}` },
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

    const verified = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'dot-env-check', command: '. env.sh; test "$FROM_ENV_SH" = ok', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch,
      sandbox: pathSandbox,
      timeoutMs: 10_000,
    });
    expect(verified.accepted).toBe(true);
    expect(verified.outcomes).toHaveLength(1);
    expect(verified.outcomes[0]?.status).toBe('passed');
    expect(verified.recorder?.exit).toBe(0);
    expect(verified.recorder?.record?.status).toBe('passed');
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

    const prevApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-secret-must-not-leak';
    try {
      const adapter = new BwrapSandboxAdapter();
      const passRes = await verifyTargetBoundPatch({
        targetRepository: targetRepo,
        baseSha,
        allowedPaths: ['src/**'],
        requiredChecks: [
          {
            id: 'ro-and-clean',
            command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); if(!fs.existsSync('deps/tool.js')) process.exit(2); try{fs.writeFileSync('deps/x','1'); process.exit(3);}catch(e){if(e.code!=='EROFS') process.exit(4);} if(process.env.ANTHROPIC_API_KEY!==undefined) process.exit(5); if(process.env.HOME!=='/tmp') process.exit(6);"`,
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
      if (prevApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = prevApiKey;
      }
      server.close();
    }
  });
});
