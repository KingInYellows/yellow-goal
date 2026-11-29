/**
 * Non-force local candidate branch publisher (TBX-R27).
 *
 * Pre-checks refs/heads/goal-gen/candidate/<runId> absence, verifies SourceCanary before and
 * after publication, reconstructs the deterministic candidate commit in an isolated temp
 * staging repo, streams delta objects into targetRepository's gitDir, and atomically creates
 * the candidate ref with old-oid 0{40} (never force-updating, never modifying HEAD/index/worktree,
 * and never pushing remotely).
 */
import path from 'node:path';
import { RunApprovalError } from '../cli/errors';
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

const ZERO_OID = '0'.repeat(40);
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function candidateRefName(runId: string): string {
  if (!SAFE_RUN_ID.test(runId) || runId.includes('..') || runId.endsWith('.lock')) {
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
  readonly canary: TargetSourceCanary;
}

export interface PublishCandidateBranchResult {
  readonly refName: string;
  readonly candidateCommit: string;
}

export async function publishCandidateBranch(
  input: PublishCandidateBranchInput,
): Promise<PublishCandidateBranchResult> {
  const refName = assertCandidateRefAbsent(input.targetRepository, input.runId);
  assertSourceCanaryIntact(input.canary);
  const identity = resolveTargetRepoIdentity(input.targetRepository);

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
    const stagedCommit = createDeterministicCandidateCommit(
      stage.checkoutPath,
      candidateTree,
      input.baseSha,
      stageGitDir,
    );
    if (stagedCommit !== input.expectedCandidateCommit) {
      throw new Error(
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

    assertSourceCanaryIntact(input.canary);
    return { refName, candidateCommit: stagedCommit };
  } finally {
    await stage.cleanup().catch(() => undefined);
  }
}
