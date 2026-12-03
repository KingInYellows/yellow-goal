/**
 * Non-force local candidate branch publisher (TBX-R27).
 *
 * Pre-checks refs/heads/goal-gen/candidate/<runId> absence, verifies SourceCanary before and
 * after publication, reconstructs the deterministic candidate commit in an isolated temp
 * staging repo, streams delta objects into targetRepository's gitDir, and atomically creates
 * the candidate ref with old-oid 0{40} (never force-updating, never modifying HEAD/index/worktree,
 * and never pushing remotely).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ObservedFixtureError, RunApprovalError } from '../cli/errors';
import {
  assertSourceCanaryIntact,
  buildTargetBoundGitEnv,
  createDeterministicCandidateCommit,
  materializeDetachedBaseCheckout,
  resolveTargetRepoIdentity,
  runTargetBoundGit,
  runTargetBoundGitBuffer,
  type TargetSourceCanary,
} from './checkout';
import { getIssuedVerificationProof, type TargetBoundVerificationResult } from './verifier';

const ZERO_OID = '0'.repeat(40);
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function candidateRefName(runId: string): string {
  if (!SAFE_RUN_ID.test(runId) || runId.includes('..') || runId.endsWith('.') || runId.endsWith('.lock')) {
    throw new Error(`invalid runId for candidate ref: ${runId}`);
  }
  return `refs/heads/goal-gen/candidate/${runId}`;
}

export function assertCandidateRefAbsent(targetRepository: string, runId: string): string {
  const refName = candidateRefName(runId);
  const identity = resolveTargetRepoIdentity(targetRepository);
  const check = runTargetBoundGit(
    [`--git-dir=${identity.gitDir}`, 'show-ref', '--verify', '--quiet', refName],
    identity.repoPath,
  );
  if (check.status === 0) {
    throw new RunApprovalError('CANDIDATE_REF_EXISTS', `candidate branch ${refName} already exists`, {
      refName,
      targetRepository: identity.repoPath,
    });
  }
  if (check.status !== 1) {
    throw new Error(`show-ref failed checking ${refName}: ${check.stderr.trim()}`);
  }
  return refName;
}

export interface PublishCandidateBranchInput {
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly runId: string;
  readonly candidatePatch: Buffer;
  readonly expectedCandidateCommit: string;
  readonly verification: TargetBoundVerificationResult;
  readonly canary: TargetSourceCanary;
}

export interface PublishCandidateBranchResult {
  readonly refName: string;
  readonly candidateCommit: string;
}

export async function publishCandidateBranch(
  input: PublishCandidateBranchInput,
  options?: { readonly onAfterUpdateRef?: () => void | Promise<void> },
): Promise<PublishCandidateBranchResult> {
  if (
    !input.verification.accepted ||
    !input.verification.decision.accepted ||
    input.verification.roMountsMutated
  ) {
    throw new ObservedFixtureError(
      'CANDIDATE_NOT_VERIFIED',
      'refusing to publish candidate branch without an accepted, unmutated verification result',
      {
        accepted: input.verification.accepted,
        decisionAccepted: input.verification.decision.accepted,
        roMountsMutated: input.verification.roMountsMutated,
        reasons: input.verification.decision.reasons,
      },
    );
  }
  if (input.verification.candidateCommit !== input.expectedCandidateCommit) {
    throw new ObservedFixtureError(
      'CANDIDATE_NOT_VERIFIED',
      `verified candidateCommit ${input.verification.candidateCommit} does not match expectedCandidateCommit ${input.expectedCandidateCommit}`,
    );
  }

  const identity = resolveTargetRepoIdentity(input.targetRepository);
  const proof = getIssuedVerificationProof(input.verification);
  const patchSha256 = createHash('sha256').update(input.candidatePatch).digest('hex');
  if (
    proof === undefined ||
    proof.targetRepository !== identity.repoPath ||
    proof.baseSha !== input.baseSha ||
    proof.candidatePatchSha256 !== patchSha256 ||
    proof.candidateTree !== input.verification.candidateTree ||
    proof.candidateCommit !== input.expectedCandidateCommit
  ) {
    throw new ObservedFixtureError(
      'CANDIDATE_NOT_VERIFIED',
      'verification result does not carry a matching verifier-issued proof for this targetRepository, baseSha, and candidatePatch',
      {
        hasProof: proof !== undefined,
        expectedCandidateCommit: input.expectedCandidateCommit,
      },
    );
  }
  if (input.canary.targetRepository !== identity.repoPath || input.canary.gitDir !== identity.gitDir) {
    throw new ObservedFixtureError('SOURCE_MUTATED', 'SourceCanary does not match targetRepository identity', {
      expectedTargetRepository: identity.repoPath,
      canaryTargetRepository: input.canary.targetRepository,
      expectedGitDir: identity.gitDir,
      canaryGitDir: input.canary.gitDir,
    });
  }
  assertSourceCanaryIntact(input.canary);
  const refName = assertCandidateRefAbsent(input.targetRepository, input.runId);

  const stage = await materializeDetachedBaseCheckout({
    targetRepository: input.targetRepository,
    baseSha: input.baseSha,
    prefix: 'goal-gen-publish-',
    seedPatch: input.candidatePatch,
  });

  try {
    const stageGitDir = path.join(stage.checkoutPath, '.git');
    const stageEnv: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
      GIT_DIR: stageGitDir,
      GIT_WORK_TREE: stage.checkoutPath,
    });

    const treeRes = runTargetBoundGit(['write-tree'], stage.checkoutPath, { env: stageEnv });
    if (treeRes.status !== 0) {
      throw new Error(`write-tree failed in publish stage: ${treeRes.stderr.trim()}`);
    }
    const candidateTree = treeRes.stdout.trim();
    if (candidateTree !== input.verification.candidateTree) {
      throw new ObservedFixtureError(
        'CANDIDATE_NOT_VERIFIED',
        `staged candidate tree ${candidateTree} does not match verified tree ${input.verification.candidateTree}`,
      );
    }
    const stagedCommit = createDeterministicCandidateCommit(
      stage.checkoutPath,
      candidateTree,
      input.baseSha,
      stageGitDir,
    );
    if (stagedCommit !== input.verification.candidateCommit || stagedCommit !== input.expectedCandidateCommit) {
      throw new ObservedFixtureError(
        'CANDIDATE_NOT_VERIFIED',
        `staged candidate commit ${stagedCommit} does not match expected verified commit ${input.expectedCandidateCommit}`,
      );
    }

    const revListRes = runTargetBoundGitBuffer(
      ['rev-list', '--objects', stagedCommit, `^${input.baseSha}`],
      stage.checkoutPath,
      { env: stageEnv },
    );
    if (revListRes.status !== 0) {
      throw new Error(`rev-list failed in publish stage: ${revListRes.stderr.trim()}`);
    }

    const packRes = runTargetBoundGitBuffer(['pack-objects', '-q', '--stdout'], stage.checkoutPath, {
      env: stageEnv,
      input: revListRes.stdout,
    });
    if (packRes.status !== 0) {
      throw new Error(`pack-objects failed in publish stage: ${packRes.stderr.trim()}`);
    }

    const unpackRes = runTargetBoundGitBuffer(
      [`--git-dir=${identity.gitDir}`, 'unpack-objects', '-q'],
      identity.repoPath,
      { input: packRes.stdout },
    );
    if (unpackRes.status !== 0) {
      throw new Error(`unpack-objects into target repository failed: ${unpackRes.stderr.trim()}`);
    }

    assertSourceCanaryIntact(input.canary);

    const updateRef = runTargetBoundGit(
      [`--git-dir=${identity.gitDir}`, 'update-ref', refName, stagedCommit, ZERO_OID],
      identity.repoPath,
    );
    if (updateRef.status !== 0) {
      const recheck = runTargetBoundGit(
        [`--git-dir=${identity.gitDir}`, 'show-ref', '--verify', '--quiet', refName],
        identity.repoPath,
      );
      if (recheck.status === 0) {
        throw new RunApprovalError('CANDIDATE_REF_EXISTS', `candidate branch ${refName} already exists`, {
          refName,
          targetRepository: identity.repoPath,
        });
      }
      throw new Error(`update-ref failed creating ${refName}: ${updateRef.stderr.trim()}`);
    }

    if (options?.onAfterUpdateRef !== undefined) {
      await options.onAfterUpdateRef();
    }

    try {
      assertSourceCanaryIntact(input.canary);
    } catch (err) {
      const rollback = runTargetBoundGit(
        [`--git-dir=${identity.gitDir}`, 'update-ref', '-d', refName, stagedCommit],
        identity.repoPath,
      );
      if (rollback.status !== 0) {
        const baseMessage = err instanceof Error ? err.message : String(err);
        throw new ObservedFixtureError(
          'SOURCE_MUTATED',
          `${baseMessage}; failed to roll back candidate ref ${refName} (exit ${rollback.status})`,
          {
            ...(err instanceof ObservedFixtureError && err.details ? err.details : {}),
            leftoverCandidateRef: refName,
            rollbackExitStatus: rollback.status,
            rollbackStderr: rollback.stderr.trim(),
          },
        );
      }
      throw err;
    }
    return { refName, candidateCommit: stagedCommit };
  } finally {
    await stage.cleanup().catch(() => undefined);
  }
}

/**
 * Compare-and-delete rollback of a candidate ref this run created (TBX-R27 step 4): deletes
 * `refName` only while it still points at `candidateCommit`, so a ref that moved is never removed,
 * and never follows a symbolic ref (`--no-deref`).
 * Touches no other ref, `HEAD`, the index or the working tree.
 */
export function rollbackCandidateBranch(targetRepository: string, refName: string, candidateCommit: string): void {
  if (!refName.startsWith('refs/heads/goal-gen/candidate/')) {
    throw new Error(`refusing to roll back a ref outside goal-gen/candidate/: ${refName}`);
  }
  // An all-zero old OID would make `update-ref -d` delete unconditionally.
  if (!/^[0-9a-f]{40}$/.test(candidateCommit) || candidateCommit === ZERO_OID) {
    throw new Error(`invalid candidate commit for rollback: ${candidateCommit}`);
  }
  const identity = resolveTargetRepoIdentity(targetRepository);
  const res = runTargetBoundGit(
    [`--git-dir=${identity.gitDir}`, 'update-ref', '--no-deref', '-d', refName, candidateCommit],
    identity.repoPath,
  );
  if (res.status !== 0) {
    throw new Error(`failed to roll back candidate ref ${refName}: ${res.stderr.trim()}`);
  }
}
