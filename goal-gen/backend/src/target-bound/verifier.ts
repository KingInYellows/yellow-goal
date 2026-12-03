/**
 * Clean-checkout offline verifier (TBX-R18, R19).
 *
 * Materializes a separate clean checkout of baseSha in os.tmpdir(), guards 0-byte patches,
 * applies candidate.patch, creates a deterministic candidate commit OID, verifies allowedPaths
 * on the staged tree, executes requiredChecks via observeTargetBoundCheckout (bwrap --unshare-net),
 * and produces a VS-04 decision without ever touching targetRepository.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { MUTATED_CANDIDATE_REASON } from '../cli/acceptance-evidence';
import type { RecorderInvocation } from '../cli/observed-fixture-decider';
import type { ObservedCheckOutcome } from '../cli/observed-fixture-observer';
import type { SandboxAdapter, SandboxReadOnlyMount } from '../sandbox/types';
import {
  buildTargetBoundGitEnv,
  createDeterministicCandidateCommit,
  materializeDetachedBaseCheckout,
  resolveTargetRepoIdentity,
  runTargetBoundGit,
  runTargetBoundGitBuffer,
} from './checkout';
import { doRelativePathsOverlap, isPathAllowed, normalizeRoMountPath, type TargetBoundRequiredCheck } from './manifest';
import {
  computeRoMountsProvenanceDigest,
  observeTargetBoundCheckout,
  type TargetBoundObservationResult,
} from './observer';
import { assertPatchTouchesOnlyAllowedPaths } from './patch-extractor';

export interface TargetBoundVerificationInput {
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly allowedPaths: readonly string[];
  readonly requiredChecks: readonly TargetBoundRequiredCheck[];
  readonly roMounts: readonly string[];
  readonly candidatePatch: Buffer;
  readonly sandbox: SandboxAdapter;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly extraRoBinds?: readonly SandboxReadOnlyMount[];
  readonly safeEnv?: Readonly<Record<string, string | undefined>>;
  readonly recorderInvoker?: (fixture: Record<string, unknown>) => Promise<RecorderInvocation>;
}

export interface TargetBoundVerificationResult {
  readonly accepted: boolean;
  readonly candidateTree: string;
  readonly candidateCommit: string;
  readonly roMountsProvenanceDigest: string;
  readonly roMountsMutated: boolean;
  readonly outcomes: ObservedCheckOutcome[];
  readonly recorder: RecorderInvocation | null;
  readonly decision: { readonly accepted: boolean; readonly reasons: string[] };
}

export interface IssuedVerificationProof {
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly candidatePatchSha256: string;
  readonly candidateTree: string;
  readonly candidateCommit: string;
}

const issuedVerificationProofs = new WeakMap<TargetBoundVerificationResult, IssuedVerificationProof>();

export function getIssuedVerificationProof(
  result: TargetBoundVerificationResult,
): IssuedVerificationProof | undefined {
  return issuedVerificationProofs.get(result);
}

function decideTargetBoundObservation(observation: TargetBoundObservationResult): {
  accepted: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (observation.faults.length > 0) {
    for (const fault of observation.faults) {
      reasons.push(`observation-fault:${fault.code}:${fault.message}`);
    }
    return { accepted: false, reasons };
  }
  if (observation.roMountsMutated) {
    reasons.push('roMounts-mutated-during-verification');
  }
  if (observation.recorder === null) {
    reasons.push('recorder-not-invoked');
    return { accepted: false, reasons };
  }
  if (observation.recorder.exit !== 0 || observation.recorder.record === undefined) {
    reasons.push(
      `recorder-exit:${observation.recorder.exit}:${observation.recorder.stderr.trim() || 'no record'}`,
    );
    return { accepted: false, reasons };
  }
  if (observation.recorder.record.status !== 'passed') {
    reasons.push(`record-status:${observation.recorder.record.status}`);
  }
  for (const row of observation.checks) {
    if (row.status !== 'passed') {
      reasons.push(`check:${row.id}:${row.status}`);
    }
    if (row.reason === MUTATED_CANDIDATE_REASON) {
      reasons.push(`leftover-mutation:${row.id}`);
    }
  }
  if (reasons.length > 0) {
    return { accepted: false, reasons };
  }
  return {
    accepted: true,
    reasons: ['all required checks observed passed inside offline sandbox'],
  };
}

export async function verifyTargetBoundPatch(
  input: TargetBoundVerificationInput,
): Promise<TargetBoundVerificationResult> {
  const normalizedRoMounts = [...new Set(input.roMounts.map(normalizeRoMountPath))].sort();
  const roMountsProvenanceDigest = computeRoMountsProvenanceDigest(input.targetRepository, normalizedRoMounts);
  const checkout = await materializeDetachedBaseCheckout({
    targetRepository: input.targetRepository,
    baseSha: input.baseSha,
    prefix: 'goal-gen-verify-',
  });

  try {
    const checkoutGitDir = path.join(checkout.checkoutPath, '.git');
    const applyEnv: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
      GIT_DIR: checkoutGitDir,
      GIT_WORK_TREE: checkout.checkoutPath,
    });
    let verifiedChangedPaths: string[] = [];

    if (input.candidatePatch.length > 0) {
      let patchTouchedPaths: string[];
      try {
        patchTouchedPaths = assertPatchTouchesOnlyAllowedPaths(input.candidatePatch, input.allowedPaths);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          accepted: false,
          candidateTree: '',
          candidateCommit: '',
          roMountsProvenanceDigest,
          roMountsMutated: false,
          outcomes: [],
          recorder: null,
          decision: { accepted: false, reasons: [message] },
        };
      }

      for (const rel of patchTouchedPaths) {
        if (normalizedRoMounts.some((mount) => doRelativePathsOverlap(rel, mount))) {
          return {
            accepted: false,
            candidateTree: '',
            candidateCommit: '',
            roMountsProvenanceDigest,
            roMountsMutated: false,
            outcomes: [],
            recorder: null,
            decision: { accepted: false, reasons: [`ro-mount-masked-candidate-path:${rel}`] },
          };
        }
      }

      const checkApply = runTargetBoundGitBuffer(
        ['-c', 'core.autocrlf=false', 'apply', '--binary', '--check'],
        checkout.checkoutPath,
        {
          env: applyEnv,
          input: input.candidatePatch,
        },
      );
      if (checkApply.status !== 0) {
        return {
          accepted: false,
          candidateTree: '',
          candidateCommit: '',
          roMountsProvenanceDigest,
          roMountsMutated: false,
          outcomes: [],
          recorder: null,
          decision: { accepted: false, reasons: ['patch-apply-failed'] },
        };
      }

      const applyRes = runTargetBoundGitBuffer(
        ['-c', 'core.autocrlf=false', 'apply', '--binary', '--index'],
        checkout.checkoutPath,
        {
          env: applyEnv,
          input: input.candidatePatch,
        },
      );
      if (applyRes.status !== 0) {
        return {
          accepted: false,
          candidateTree: '',
          candidateCommit: '',
          roMountsProvenanceDigest,
          roMountsMutated: false,
          outcomes: [],
          recorder: null,
          decision: { accepted: false, reasons: ['patch-apply-failed'] },
        };
      }

      const diffNames = runTargetBoundGit(
        ['-c', 'core.quotePath=false', 'diff', '--cached', '--name-only', '--no-renames', '-z', input.baseSha],
        checkout.checkoutPath,
        { env: applyEnv },
      );
      if (diffNames.status !== 0) {
        return {
          accepted: false,
          candidateTree: '',
          candidateCommit: '',
          roMountsProvenanceDigest,
          roMountsMutated: false,
          outcomes: [],
          recorder: null,
          decision: { accepted: false, reasons: ['patch-apply-failed'] },
        };
      }
      const changedPaths = diffNames.stdout
        .split('\0')
        .filter((p) => p.length > 0);
      verifiedChangedPaths = changedPaths;
      const changedSet = new Set(changedPaths);

      for (const rel of changedPaths) {
        if (rel === '.git' || rel.startsWith('.git/') || !isPathAllowed(rel, input.allowedPaths)) {
          return {
            accepted: false,
            candidateTree: '',
            candidateCommit: '',
            roMountsProvenanceDigest,
            roMountsMutated: false,
            outcomes: [],
            recorder: null,
            decision: { accepted: false, reasons: [`unauthorized-patch-path:${rel}`] },
          };
        }
        if (normalizedRoMounts.some((mount) => doRelativePathsOverlap(rel, mount))) {
          return {
            accepted: false,
            candidateTree: '',
            candidateCommit: '',
            roMountsProvenanceDigest,
            roMountsMutated: false,
            outcomes: [],
            recorder: null,
            decision: { accepted: false, reasons: [`ro-mount-masked-candidate-path:${rel}`] },
          };
        }
      }

      const lsFiles = runTargetBoundGit(['-c', 'core.quotePath=false', 'ls-files', '-s', '-z'], checkout.checkoutPath, {
        env: applyEnv,
      });
      if (lsFiles.status !== 0) {
        return {
          accepted: false,
          candidateTree: '',
          candidateCommit: '',
          roMountsProvenanceDigest,
          roMountsMutated: false,
          outcomes: [],
          recorder: null,
          decision: { accepted: false, reasons: ['patch-apply-failed'] },
        };
      }
      for (const entry of lsFiles.stdout.split('\0')) {
        if (entry === '') continue;
        const match = /^([0-7]{6})\s+[0-9a-f]{40}\s+\d+\t([\s\S]+)$/.exec(entry);
        if (match === null) {
          return {
            accepted: false,
            candidateTree: '',
            candidateCommit: '',
            roMountsProvenanceDigest,
            roMountsMutated: false,
            outcomes: [],
            recorder: null,
            decision: { accepted: false, reasons: ['unparseable-index-entry'] },
          };
        }
        const [, mode, rel] = match;
        if (rel !== undefined && changedSet.has(rel) && (mode === '120000' || mode === '160000')) {
          return {
            accepted: false,
            candidateTree: '',
            candidateCommit: '',
            roMountsProvenanceDigest,
            roMountsMutated: false,
            outcomes: [],
            recorder: null,
            decision: { accepted: false, reasons: [`forbidden-entry-mode:${mode}:${rel}`] },
          };
        }
      }
    }

    const writeTreeRes = runTargetBoundGit(['write-tree'], checkout.checkoutPath, { env: applyEnv });
    if (writeTreeRes.status !== 0) {
      throw new Error(`write-tree failed in verification checkout: ${writeTreeRes.stderr.trim()}`);
    }
    const candidateTree = writeTreeRes.stdout.trim();
    const candidateCommit = createDeterministicCandidateCommit(
      checkout.checkoutPath,
      candidateTree,
      input.baseSha,
      checkoutGitDir,
    );
    const updateHeadRes = runTargetBoundGit(['update-ref', '--no-deref', 'HEAD', candidateCommit], checkout.checkoutPath, {
      env: applyEnv,
    });
    if (updateHeadRes.status !== 0) {
      throw new Error(`update-ref HEAD failed in verification checkout: ${updateHeadRes.stderr.trim()}`);
    }

    const baseGitEnv: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
      GIT_DIR: checkout.baseGitDir,
    });
    if (input.candidatePatch.length === 0) {
      const baseCommit = createDeterministicCandidateCommit(
        checkout.root,
        candidateTree,
        input.baseSha,
        checkout.baseGitDir,
      );
      if (baseCommit !== candidateCommit) {
        throw new Error(`baseGitDir commit ${baseCommit} does not match checkout commit ${candidateCommit}`);
      }
    } else {
      const revListRes = runTargetBoundGitBuffer(
        ['rev-list', '--objects', candidateCommit, `^${input.baseSha}`],
        checkout.checkoutPath,
        { env: applyEnv },
      );
      if (revListRes.status !== 0) {
        throw new Error(`rev-list failed in verification checkout: ${revListRes.stderr.trim()}`);
      }
      const packRes = runTargetBoundGitBuffer(['pack-objects', '-q', '--stdout'], checkout.checkoutPath, {
        env: applyEnv,
        input: revListRes.stdout,
      });
      if (packRes.status !== 0) {
        throw new Error(`pack-objects failed in verification checkout: ${packRes.stderr.trim()}`);
      }
      const unpackRes = runTargetBoundGitBuffer(
        [`--git-dir=${checkout.baseGitDir}`, 'unpack-objects', '-q'],
        checkout.root,
        { env: baseGitEnv, input: packRes.stdout },
      );
      if (unpackRes.status !== 0) {
        throw new Error(`unpack-objects into baseGitDir failed: ${unpackRes.stderr.trim()}`);
      }
    }
    const updateBaseHeadRes = runTargetBoundGit(
      [`--git-dir=${checkout.baseGitDir}`, 'update-ref', '--no-deref', 'HEAD', candidateCommit],
      checkout.root,
      { env: baseGitEnv },
    );
    if (updateBaseHeadRes.status !== 0) {
      throw new Error(`update-ref HEAD failed in baseGitDir: ${updateBaseHeadRes.stderr.trim()}`);
    }

    const observation = await observeTargetBoundCheckout({
      checkoutPath: checkout.checkoutPath,
      engineGitDir: checkout.baseGitDir,
      baseSha: input.baseSha,
      candidateCommit,
      candidateTree,
      requiredChecks: input.requiredChecks,
      roMounts: normalizedRoMounts,
      candidateChangedPaths: verifiedChangedPaths,
      targetRepository: input.targetRepository,
      sandbox: input.sandbox,
      timeoutMs: input.timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.extraRoBinds !== undefined ? { extraRoBinds: input.extraRoBinds } : {}),
      ...(input.safeEnv !== undefined ? { safeEnv: input.safeEnv } : {}),
      ...(input.recorderInvoker !== undefined ? { recorderInvoker: input.recorderInvoker } : {}),
    });

    const decision = decideTargetBoundObservation(observation);
    const result: TargetBoundVerificationResult = {
      accepted: decision.accepted,
      candidateTree,
      candidateCommit,
      roMountsProvenanceDigest: observation.roMountsProvenanceDigest,
      roMountsMutated: observation.roMountsMutated,
      outcomes: observation.checks,
      recorder: observation.recorder,
      decision,
    };
    if (result.accepted && result.decision.accepted && !result.roMountsMutated) {
      issuedVerificationProofs.set(result, {
        targetRepository: resolveTargetRepoIdentity(input.targetRepository).repoPath,
        baseSha: input.baseSha,
        candidatePatchSha256: createHash('sha256').update(input.candidatePatch).digest('hex'),
        candidateTree,
        candidateCommit,
      });
    }
    return result;
  } finally {
    await checkout.cleanup().catch(() => undefined);
  }
}
