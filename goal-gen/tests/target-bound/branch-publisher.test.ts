/**
 * TBX-R27 / A4: non-force local candidate branch publisher (`refs/heads/goal-gen/candidate/<runId>`),
 * leaving HEAD/index/dirty worktree untouched, refusing existing refs (`CANDIDATE_REF_EXISTS`),
 * and failing closed on SourceCanary mutation.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ObservedFixtureError, RunApprovalError } from '../../backend/src/cli/errors';
import { createSandboxPreflightProof, type SandboxAdapter } from '../../backend/src/sandbox/types';
import {
  assertCandidateRefAbsent,
  candidateRefName,
  captureSourceCanary,
  extractFilteredCandidatePatch,
  materializeDetachedBaseCheckout,
  publishCandidateBranch,
  rollbackCandidateBranch,
  verifyTargetBoundPatch,
  type TargetBoundVerificationResult,
} from '../../backend/src/target-bound';

function runGit(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function passingMockSandbox(): SandboxAdapter {
  return {
    kind: 'mock-publish-verifier',
    async preflight() {
      return {
        ok: true,
        adapter: 'mock-publish-verifier',
        proof: createSandboxPreflightProof({
          adapter: 'mock-publish-verifier',
          capabilities: { userns: true, pidns: true, netns: true },
        }),
      };
    },
    async runWorker() {
      throw new Error('not expected');
    },
    async runVerifier(_profile, request) {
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
    },
  };
}

let tempDir: string;
let targetRepo: string;
let baseSha: string;
let headSha: string;
let candidatePatch: Buffer;
let expectedCandidateCommit: string;
let verification: TargetBoundVerificationResult;

beforeEach(async () => {
  tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-publish-')));
  targetRepo = path.join(tempDir, 'target');
  await mkdir(path.join(targetRepo, 'src'), { recursive: true });
  await writeFile(path.join(targetRepo, 'src', 'index.ts'), 'export const val = 1;\n', 'utf8');

  runGit(targetRepo, ['init', '-q']);
  runGit(targetRepo, ['add', '-A']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'base']);
  baseSha = runGit(targetRepo, ['rev-parse', 'HEAD']);

  // Advance target HEAD on a different branch + dirty working tree + untracked file
  runGit(targetRepo, ['checkout', '-q', '-b', 'operator-branch']);
  await writeFile(path.join(targetRepo, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');
  runGit(targetRepo, ['add', '-A']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'ahead']);
  headSha = runGit(targetRepo, ['rev-parse', 'HEAD']);

  await writeFile(path.join(targetRepo, 'src', 'index.ts'), 'export const val = "dirty-local";\n', 'utf8');
  await writeFile(path.join(targetRepo, 'untracked.txt'), 'leave me alone\n', 'utf8');

  const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
  try {
    await writeFile(path.join(checkout.checkoutPath, 'src', 'index.ts'), 'export const val = 42;\n', 'utf8');
    const extracted = extractFilteredCandidatePatch({
      checkoutPath: checkout.checkoutPath,
      baseGitDir: checkout.baseGitDir,
      baseSha,
      allowedPaths: ['src/**'],
    });
    if (!extracted.ok) throw new Error('expected ok extract');
    candidatePatch = extracted.patch;

    const verif = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'ok', command: 'test -f src/index.ts', cwd: '.' }],
      roMounts: [],
      candidatePatch,
      sandbox: passingMockSandbox(),
      timeoutMs: 10_000,
    });
    if (!verif.accepted) throw new Error('expected verified');
    verification = verif;
    expectedCandidateCommit = verif.candidateCommit;
  } finally {
    await checkout.cleanup();
  }
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('non-force local candidate branch publisher (TBX-R27)', () => {
  it('publishes refs/heads/goal-gen/candidate/<runId> off baseSha leaving HEAD, index, and dirty worktree untouched', async () => {
    const runId = 'run-001';
    const canary = captureSourceCanary(targetRepo);
    expect(assertCandidateRefAbsent(targetRepo, runId)).toBe(candidateRefName(runId));

    const published = await publishCandidateBranch({
      targetRepository: targetRepo,
      baseSha,
      runId,
      candidatePatch,
      expectedCandidateCommit,
      verification,
      canary,
    });
    expect(published.refName).toBe('refs/heads/goal-gen/candidate/run-001');
    expect(published.candidateCommit).toBe(expectedCandidateCommit);
    expect(runGit(targetRepo, ['rev-parse', published.refName])).toBe(expectedCandidateCommit);
    expect(runGit(targetRepo, ['rev-parse', `${published.refName}^`])).toBe(baseSha);

    // Target HEAD, branch, dirty edit, untracked file, and worktree list remain 100% untouched
    expect(runGit(targetRepo, ['rev-parse', 'HEAD'])).toBe(headSha);
    expect(runGit(targetRepo, ['symbolic-ref', '--short', 'HEAD'])).toBe('operator-branch');
    expect(await readFile(path.join(targetRepo, 'src', 'index.ts'), 'utf8')).toBe('export const val = "dirty-local";\n');
    expect(await readFile(path.join(targetRepo, 'untracked.txt'), 'utf8')).toBe('leave me alone\n');
    expect(existsSync(path.join(targetRepo, '.git', 'worktrees'))).toBe(false);
  });

  it('refuses non-force when candidate ref already exists (CANDIDATE_REF_EXISTS)', async () => {
    const runId = 'run-dup';
    const canary = captureSourceCanary(targetRepo);
    await publishCandidateBranch({
      targetRepository: targetRepo,
      baseSha,
      runId,
      candidatePatch,
      expectedCandidateCommit,
      verification,
      canary,
    });

    await expect(
      publishCandidateBranch({
        targetRepository: targetRepo,
        baseSha,
        runId,
        candidatePatch,
        expectedCandidateCommit,
        verification,
        canary,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof RunApprovalError && err.code === 'CANDIDATE_REF_EXISTS');
    expect(runGit(targetRepo, ['rev-parse', candidateRefName(runId)])).toBe(expectedCandidateCommit);
  });

  it('fails closed if SourceCanary detects out-of-band HEAD/index mutation before publish', async () => {
    const canary = captureSourceCanary(targetRepo);
    runGit(targetRepo, ['add', 'untracked.txt']);

    await expect(
      publishCandidateBranch({
        targetRepository: targetRepo,
        baseSha,
        runId: 'run-mutated',
        candidatePatch,
        expectedCandidateCommit,
        verification,
        canary,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'SOURCE_MUTATED');

    const check = spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', candidateRefName('run-mutated')]);
    expect(check.status).toBe(1);
  });

  it('rejects a SourceCanary captured from a different repository', async () => {
    const otherRepo = path.join(tempDir, 'other-repo');
    await mkdir(path.join(otherRepo, 'src'), { recursive: true });
    await writeFile(path.join(otherRepo, 'src', 'other.ts'), 'export const x = 1;\n', 'utf8');
    runGit(otherRepo, ['init', '-q']);
    runGit(otherRepo, ['add', '-A']);
    runGit(otherRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'other']);
    const foreignCanary = captureSourceCanary(otherRepo);

    await expect(
      publishCandidateBranch({
        targetRepository: targetRepo,
        baseSha,
        runId: 'run-foreign-canary',
        candidatePatch,
        expectedCandidateCommit,
        verification,
        canary: foreignCanary,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'SOURCE_MUTATED');

    const check = spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', candidateRefName('run-foreign-canary')]);
    expect(check.status).toBe(1);
  });

  it('refuses to publish when verification is rejected, roMounts mutated, or candidate tree/commit mismatches', async () => {
    const canary = captureSourceCanary(targetRepo);
    const badCases = [
      { ...verification, accepted: false },
      { ...verification, decision: { accepted: false, reasons: ['check:ok:failed'] } },
      { ...verification, roMountsMutated: true },
      { ...verification, candidateCommit: '0'.repeat(40) },
      { ...verification, candidateTree: '0'.repeat(40) },
    ];
    for (let i = 0; i < badCases.length; i += 1) {
      const runId = `run-unverified-${i}`;
      await expect(
        publishCandidateBranch({
          targetRepository: targetRepo,
          baseSha,
          runId,
          candidatePatch,
          expectedCandidateCommit,
          verification: badCases[i]!,
          canary,
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'CANDIDATE_NOT_VERIFIED');

      const check = spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', candidateRefName(runId)]);
      expect(check.status).toBe(1);
    }
  });

  it('rejects trailing dot and other invalid ref components in candidateRefName', () => {
    expect(() => candidateRefName('abc.')).toThrow();
    expect(() => candidateRefName('abc..def')).toThrow();
    expect(() => candidateRefName('abc.lock')).toThrow();
    expect(() => candidateRefName('.abc')).toThrow();
    expect(() => candidateRefName('')).toThrow();
  });

  it('rolls back the candidate ref via compare-and-delete if post-update-ref SourceCanary fails', async () => {
    const canary = captureSourceCanary(targetRepo);
    const runId = 'run-post-mutated';

    await expect(
      publishCandidateBranch(
        {
          targetRepository: targetRepo,
          baseSha,
          runId,
          candidatePatch,
          expectedCandidateCommit,
          verification,
          canary,
        },
        {
          onAfterUpdateRef: () => {
            runGit(targetRepo, ['add', 'untracked.txt']);
          },
        },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'SOURCE_MUTATED');

    const check = spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', candidateRefName(runId)]);
    expect(check.status).toBe(1);
  });

  it('leaves an interrupted publication for inspection and refuses to adopt the ref on retry', async () => {
    const runId = 'interrupted';
    const input = {
      targetRepository: targetRepo, baseSha, runId, candidatePatch, expectedCandidateCommit, verification,
      canary: captureSourceCanary(targetRepo),
    };
    await expect(publishCandidateBranch(input, {
      onAfterUpdateRef: () => { throw new Error('interrupted after update-ref'); },
    })).rejects.toThrow('interrupted after update-ref');
    const ref = candidateRefName(runId);
    expect(runGit(targetRepo, ['rev-parse', ref])).toBe(expectedCandidateCommit);
    expect(runGit(targetRepo, ['rev-parse', `${ref}^`])).toBe(baseSha);
    await expect(publishCandidateBranch(input)).rejects.toMatchObject({ code: 'CANDIDATE_REF_EXISTS' });
    expect(runGit(targetRepo, ['rev-parse', ref])).toBe(expectedCandidateCommit);
    expect(runGit(targetRepo, ['rev-parse', 'HEAD'])).toBe(headSha);
  });

  it('rejects a forged/cloned verification object or mismatched candidatePatch even when accepted=true', async () => {
    const canary = captureSourceCanary(targetRepo);
    const clonedVerification: TargetBoundVerificationResult = {
      ...verification,
      decision: { ...verification.decision, reasons: [...verification.decision.reasons] },
    };

    await expect(
      publishCandidateBranch({
        targetRepository: targetRepo,
        baseSha,
        runId: 'run-forged-verif',
        candidatePatch,
        expectedCandidateCommit,
        verification: clonedVerification,
        canary,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'CANDIDATE_NOT_VERIFIED');

    const alteredPatch = Buffer.from(`${candidatePatch.toString('utf8')}\n`, 'utf8');
    await expect(
      publishCandidateBranch({
        targetRepository: targetRepo,
        baseSha,
        runId: 'run-mismatched-patch',
        candidatePatch: alteredPatch,
        expectedCandidateCommit,
        verification,
        canary,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'CANDIDATE_NOT_VERIFIED');

    expect(
      spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', candidateRefName('run-forged-verif')]).status,
    ).toBe(1);
    expect(
      spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', candidateRefName('run-mismatched-patch')])
        .status,
    ).toBe(1);
  });
});

describe('candidate ref rollback (TBX-R27 step 4)', () => {
  const refName = candidateRefName('run-rollback');
  const refExists = (ref: string): boolean => spawnSync('git', ['-C', targetRepo, 'show-ref', '--verify', '--quiet', ref]).status === 0;

  // Any commit the target already has stands in for the candidate commit here.
  it('deletes the candidate ref only while it still points at the candidate commit', () => {
    runGit(targetRepo, ['update-ref', refName, headSha]);
    rollbackCandidateBranch(targetRepo, refName, headSha);
    expect(refExists(refName)).toBe(false);
    expect(runGit(targetRepo, ['rev-parse', 'HEAD'])).toBe(headSha);
  });

  it('leaves a moved ref in place and throws', () => {
    runGit(targetRepo, ['update-ref', refName, baseSha]);
    expect(() => rollbackCandidateBranch(targetRepo, refName, headSha)).toThrow(/failed to roll back/);
    expect(runGit(targetRepo, ['rev-parse', refName])).toBe(baseSha);
  });

  it('refuses refs outside goal-gen/candidate/, malformed commits and the all-zero OID before running git', () => {
    expect(() => rollbackCandidateBranch(targetRepo, 'refs/heads/operator-branch', headSha)).toThrow(/outside goal-gen\/candidate/);
    expect(() => rollbackCandidateBranch(targetRepo, refName, 'abc')).toThrow(/invalid candidate commit/);
    expect(() => rollbackCandidateBranch(targetRepo, refName, '0'.repeat(40))).toThrow(/invalid candidate commit/);
    expect(runGit(targetRepo, ['rev-parse', 'operator-branch'])).toBe(headSha);
  });

  it('does not follow a symbolic candidate ref to the branch it names', () => {
    runGit(targetRepo, ['update-ref', 'refs/heads/victim', headSha]);
    runGit(targetRepo, ['symbolic-ref', refName, 'refs/heads/victim']);
    try {
      rollbackCandidateBranch(targetRepo, refName, headSha);
    } catch {
      // Either outcome is fine as long as the branch it points at survives.
    }
    expect(runGit(targetRepo, ['rev-parse', 'refs/heads/victim'])).toBe(headSha);
  });
});
