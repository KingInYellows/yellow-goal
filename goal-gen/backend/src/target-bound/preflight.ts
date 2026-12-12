/**
 * Target-bound pre-consumption validation and single-use consumption sequence (`TBX-R11`, `R12`).
 *
 * Enforces the exact pre-consumption refusal order before spending an approval or reserving
 * evidence destinations:
 *   1. Recompute pure `TargetBoundManifest` (`MANIFEST_INVALID`)
 *   2. `verifyTargetBoundApproval` (`APPROVAL_MISSING` | `APPROVAL_INVALID` |
 *      `APPROVAL_ENGINE_MISMATCH` | `APPROVAL_HASH_MISMATCH` | `APPROVAL_EXPIRED` |
 *      `APPROVAL_CONSUMED`)
 *   3. `assertAuthModeMatchesEnv` (`AUTH_MODE_MISMATCH`)
 *   4. `assertSandboxAvailable` + `assertTargetBoundToolsAllowed` (`SANDBOX_UNAVAILABLE` /
 *      `TOOLS_UNCONFINED`)
 *   5. `validateTargetBoundBaseSha` + `validateTargetBoundRoMounts` (`BASE_SHA_UNKNOWN` ->
 *      `RO_MOUNT_INVALID`)
 *   6. `assertEvidenceDestinations` (`EVIDENCE_DESTINATION_REFUSED`)
 *   7. Pre-consumption `AbortSignal` (`RUN_CANCELLED`)
 *   8. `consumeRunApproval` -> `reserveEvidenceDestinations` -> `captureSourceCanary`
 */
import { RunApprovalError } from '../cli/errors';
import {
  consumeRunApproval,
  verifyTargetBoundApproval,
  type ApprovalStateOptions,
  type VerifiedTargetBoundApproval,
} from '../cli/run-approval-verifier';
import { assertAuthModeMatchesEnv } from '../executors/real-run-guards';
import {
  assertEvidenceDestinations,
  releaseEvidenceReservation,
  reserveEvidenceDestinations,
  type EvidenceReservation,
} from '../real-run/evidence-destinations';
import { assertSandboxAvailable } from '../sandbox/bwrap-sandbox-adapter';
import type { SandboxAdapter, SandboxPreflightProof } from '../sandbox/types';
import {
  captureSourceCanary,
  validateTargetBoundBaseSha,
  type TargetSourceCanary,
  type TargetSourceIdentity,
} from './checkout';
import {
  assertTargetBoundToolsAllowed,
  buildTargetBoundManifest,
  validateTargetBoundRoMounts,
  type TargetBoundManifest,
  type TargetBoundManifestInputs,
} from './manifest';

/**
 * A failure after the approval marker was consumed (evidence reservation or SourceCanary capture).
 * The approval is spent, so callers must report a failed consumed run, never a pre-run refusal.
 */
export class TargetBoundPostConsumptionError extends Error {
  constructor(
    readonly stage: 'reserve-evidence' | 'source-canary',
    readonly approvalId: string,
    readonly manifestHash: string,
    readonly baseSha: string,
    override readonly cause: unknown,
    /** The approved manifest the consumed run was bound to, so callers can report the start. */
    readonly manifest: TargetBoundManifest,
  ) {
    super(`${stage} failed after approval consumption: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'TargetBoundPostConsumptionError';
  }
}

export interface PreflightTargetBoundRunInput extends ApprovalStateOptions {
  readonly manifestInputs: TargetBoundManifestInputs;
  readonly approvalPath: string | undefined;
  readonly sandbox: SandboxAdapter;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly clock?: () => Date;
  /** The engine may identify subsequent refusals only after verification has succeeded. */
  readonly onApprovalVerified?: (approvalId: string) => void;
}

export interface PreflightTargetBoundRunResult {
  readonly manifest: TargetBoundManifest;
  readonly manifestHash: string;
  readonly verified: VerifiedTargetBoundApproval;
  readonly preflightProof: SandboxPreflightProof;
  readonly identity: TargetSourceIdentity;
  readonly reservation: EvidenceReservation;
  readonly canary: TargetSourceCanary;
}

export async function preflightTargetBoundRun(
  input: PreflightTargetBoundRunInput,
): Promise<PreflightTargetBoundRunResult> {
  const manifest = buildTargetBoundManifest(input.manifestInputs);

  const verified = await verifyTargetBoundApproval({
    approvalPath: input.approvalPath,
    expectedManifest: manifest,
    engineVersion: manifest.engineVersion,
    ...(input.clock !== undefined ? { clock: input.clock } : {}),
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
  });

  input.onApprovalVerified?.(verified.approvalId);
  assertAuthModeMatchesEnv(manifest.authMode, input.env ?? process.env);

  const preflightProof = await assertSandboxAvailable(input.sandbox);
  assertTargetBoundToolsAllowed(manifest.allowedTools, preflightProof);

  const { identity } = validateTargetBoundBaseSha(manifest.targetRepository, manifest.baseSha);
  validateTargetBoundRoMounts(manifest.targetRepository, manifest.roMounts);

  assertEvidenceDestinations(manifest.evidence, { targetRepository: manifest.targetRepository });

  if (input.signal?.aborted) {
    throw new RunApprovalError('RUN_CANCELLED', 'target-bound run cancelled before approval consumption');
  }

  await consumeRunApproval(verified, {
    ...(input.clock !== undefined ? { clock: input.clock } : {}),
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
  });

  const postConsumption = (stage: 'reserve-evidence' | 'source-canary', err: unknown): TargetBoundPostConsumptionError =>
    new TargetBoundPostConsumptionError(stage, verified.approvalId, verified.manifestHash, manifest.baseSha, err, manifest);
  let reservation: ReturnType<typeof reserveEvidenceDestinations>;
  try {
    reservation = reserveEvidenceDestinations(manifest.evidence);
  } catch (err) {
    throw postConsumption('reserve-evidence', err);
  }
  let canary: TargetSourceCanary;
  try {
    canary = captureSourceCanary(manifest.targetRepository);
  } catch (err) {
    releaseEvidenceReservation(reservation);
    throw postConsumption('source-canary', err);
  }

  return {
    manifest,
    manifestHash: verified.manifestHash,
    verified,
    preflightProof,
    identity,
    reservation,
    canary,
  };
}
