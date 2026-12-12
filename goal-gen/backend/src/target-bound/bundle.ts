/**
 * Durable target-bound acceptance bundle persistence and fresh-process offline reproduction
 * (`yellow-goal/target-bound-bundle/v1`, TBX-R20, R21).
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { assertBundleBound } from '../cli/candidate-offline-bundle';
import { CliUsageError, ObservedFixtureError } from '../cli/errors';
import { DIRECTORY_NOFOLLOW_FLAGS, O_NOFOLLOW_FLAG, pathThroughFd } from '../cli/fd-path';
import {
  ENGINE_SOURCES,
  packageVersion,
  runtimeLabel,
  sha256File,
  sha256Hex,
  type RuntimeLabel,
} from '../cli/implementation-revision';
import type { RecorderInvocation } from '../cli/observed-fixture-decider';
import type { ObservedCheckOutcome } from '../cli/observed-fixture-observer';
import { verifyTargetBoundApprovalForReproduce } from '../cli/run-approval-verifier';
import { canonicalJson } from '../packs/canonical-json';
import { BwrapSandboxAdapter } from '../sandbox/bwrap-sandbox-adapter';
import type { SandboxAdapter, SandboxReadOnlyMount } from '../sandbox/types';
import { validateTargetBoundBaseSha } from './checkout';
import {
  computeRequiredChecksDigest,
  TargetBoundRequiredCheckSchema,
  validateTargetBoundRoMounts,
  type TargetBoundRequiredCheck,
} from './manifest';
import { computeRoMountsProvenanceDigest } from './observer';
import { assertPatchTouchesOnlyAllowedPaths, DEFAULT_MAX_CANDIDATE_PATCH_BYTES } from './patch-extractor';
import { verifyTargetBoundPatch } from './verifier';

export const TargetBoundBundleSchemaVersion = 'yellow-goal/target-bound-bundle/v1' as const;
export const TARGET_BOUND_COMPLETE_MARKER = 'COMPLETE';
export const TARGET_BOUND_MANIFEST_NAME = 'manifest.json';
export const TARGET_BOUND_PATCH_NAME = 'candidate.patch';
export const MAX_TARGET_BOUND_BUNDLE_MANIFEST_BYTES = 16 * 1024 * 1024;
export const MAX_TARGET_BOUND_BUNDLE_PATCH_BYTES = DEFAULT_MAX_CANDIDATE_PATCH_BYTES;

export const TARGET_BOUND_ENGINE_SOURCES = [
  ...ENGINE_SOURCES,
  'backend/src/sandbox/types.ts',
  'backend/src/sandbox/bwrap-sandbox-adapter.ts',
  'backend/src/sandbox/index.ts',
  'backend/src/target-bound/manifest.ts',
  'backend/src/target-bound/checkout.ts',
  'backend/src/target-bound/patch-extractor.ts',
  'backend/src/target-bound/observer.ts',
  'backend/src/target-bound/verifier.ts',
  'backend/src/target-bound/bundle.ts',
  'backend/src/target-bound/branch-publisher.ts',
  'backend/src/target-bound/preflight.ts',
  'backend/src/target-bound/index.ts',
  'backend/src/real-run/target-bound-engine.ts',
  'backend/src/real-run/target-bound-worker.ts',
  'backend/src/real-run/target-bound-spend-ledger.ts',
  'backend/src/real-run/spend-ledger.ts',
  // Modules the worker and engine import for tool policy, failure classes and evidence paths.
  'backend/src/executors/claude-process.ts',
  'backend/src/executors/real-run-guards.ts',
  'backend/src/real-run/evidence-destinations.ts',
  'backend/src/real-run/outcome.ts',
] as const;

export function targetBoundSourceDigest(): string {
  const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const pieces = TARGET_BOUND_ENGINE_SOURCES.map(
    (name) => `${name}:${sha256File(path.join(packageRoot, name))}`,
  );
  return sha256Hex(pieces.join('\n'));
}

export function targetBoundImplementationRevision(manifestHash: string): string {
  return `goal-gen@${packageVersion()}#${sha256Hex(`${targetBoundSourceDigest()}:${manifestHash}`)}`;
}

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export interface TargetBoundAttemptRecord {
  readonly attemptIndex: number;
  readonly candidateTree: string;
  readonly candidateCommit: string;
  readonly outOfScopeChanges: string[];
  readonly outcomes: ObservedCheckOutcome[];
  readonly recorder: RecorderInvocation | null;
  readonly decision: { readonly accepted: boolean; readonly reasons: string[] };
}

export interface TargetBoundAcceptanceBundle {
  readonly schemaVersion: typeof TargetBoundBundleSchemaVersion;
  readonly implementationRevision: string;
  readonly engineVersion: string;
  readonly runtime: RuntimeLabel;
  readonly approvalId: string;
  readonly manifestHash: string;
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly allowedPaths: string[];
  readonly roMounts: {
    readonly paths: string[];
    readonly provenanceDigest: string;
  };
  readonly requiredChecks: TargetBoundRequiredCheck[];
  readonly requiredChecksDigest: string;
  readonly candidatePatch: {
    readonly path: typeof TARGET_BOUND_PATCH_NAME;
    readonly sha256: string;
    readonly byteLength: number;
  };
  readonly candidateTree: string;
  readonly candidateCommit: string;
  readonly candidateBranch: string | null;
  readonly outOfScopeChanges: string[];
  readonly attempts: TargetBoundAttemptRecord[];
  readonly decision: { readonly accepted: boolean; readonly reasons: string[] };
  readonly reproduction: { readonly argv: string[] };
}

const TargetBoundAttemptSchema = z
  .object({
    attemptIndex: z.number().int().positive(),
    candidateTree: z.string(),
    candidateCommit: z.string(),
    outOfScopeChanges: z.array(z.string()),
    outcomes: z.array(z.record(z.unknown())),
    recorder: z.record(z.unknown()).nullable(),
    decision: z.object({ accepted: z.boolean(), reasons: z.array(z.string()) }),
  })
  .passthrough();

const TargetBoundBundleSchema = z
  .object({
    schemaVersion: z.literal(TargetBoundBundleSchemaVersion),
    implementationRevision: z.string().min(1),
    engineVersion: z.string().min(1),
    runtime: z
      .object({
        node: z.string().min(1),
        dependencies: z.object({ tsx: z.string().min(1), zod: z.string().min(1) }),
      })
      .passthrough(),
    approvalId: z.string().uuid(),
    manifestHash: z.string().regex(HEX64),
    targetRepository: z.string().min(1),
    baseSha: z.string().regex(HEX40),
    allowedPaths: z.array(z.string().min(1)).min(1),
    roMounts: z.object({
      paths: z.array(z.string()),
      provenanceDigest: z.string().regex(HEX64),
    }),
    requiredChecks: z.array(TargetBoundRequiredCheckSchema).min(1),
    requiredChecksDigest: z.string().regex(HEX64),
    candidatePatch: z.object({
      path: z.literal(TARGET_BOUND_PATCH_NAME),
      sha256: z.string().regex(HEX64),
      byteLength: z.number().int().nonnegative(),
    }),
    candidateTree: z.string(),
    candidateCommit: z.string(),
    candidateBranch: z.string().nullable(),
    outOfScopeChanges: z.array(z.string()),
    attempts: z.array(TargetBoundAttemptSchema),
    decision: z.object({ accepted: z.boolean(), reasons: z.array(z.string()) }),
    reproduction: z.object({ argv: z.array(z.string()) }),
  })
  .passthrough();

export interface BuildTargetBoundBundleInput {
  readonly engineVersion: string;
  readonly approvalId: string;
  readonly manifestHash: string;
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly allowedPaths: readonly string[];
  readonly roMounts: readonly string[];
  readonly roMountsProvenanceDigest: string;
  readonly requiredChecks: readonly TargetBoundRequiredCheck[];
  readonly patchBytes: Buffer;
  readonly candidateTree: string;
  readonly candidateCommit: string;
  readonly candidateBranch?: string | null;
  readonly outOfScopeChanges: readonly string[];
  readonly attempts: readonly TargetBoundAttemptRecord[];
  readonly decision: { readonly accepted: boolean; readonly reasons: readonly string[] };
}

export function buildTargetBoundBundle(input: BuildTargetBoundBundleInput): TargetBoundAcceptanceBundle {
  const requiredChecks = input.requiredChecks.map((check) => ({
    id: check.id,
    command: check.command,
    cwd: check.cwd,
  }));
  const requiredChecksDigest = computeRequiredChecksDigest(requiredChecks);
  const intendedBranch =
    input.decision.accepted && typeof input.candidateBranch === 'string' && input.candidateBranch.length > 0
      ? input.candidateBranch
      : null;

  return {
    schemaVersion: TargetBoundBundleSchemaVersion,
    implementationRevision: targetBoundImplementationRevision(input.manifestHash),
    engineVersion: input.engineVersion,
    runtime: runtimeLabel(),
    approvalId: input.approvalId,
    manifestHash: input.manifestHash,
    targetRepository: input.targetRepository,
    baseSha: input.baseSha,
    allowedPaths: [...input.allowedPaths],
    roMounts: {
      paths: [...input.roMounts],
      provenanceDigest: input.roMountsProvenanceDigest,
    },
    requiredChecks,
    requiredChecksDigest,
    candidatePatch: {
      path: TARGET_BOUND_PATCH_NAME,
      sha256: sha256Hex(input.patchBytes),
      byteLength: input.patchBytes.length,
    },
    candidateTree: input.candidateTree,
    candidateCommit: input.candidateCommit,
    candidateBranch: intendedBranch,
    outOfScopeChanges: [...input.outOfScopeChanges],
    attempts: [...input.attempts],
    decision: {
      accepted: input.decision.accepted,
      reasons: [...input.decision.reasons],
    },
    reproduction: { argv: ['acceptance', 'reproduce'] },
  };
}

function writeBufferExclusive(root: string, name: string, data: Buffer): void {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;
  const fd = openSync(path.join(root, name), flags, 0o644);
  try {
    let offset = 0;
    while (offset < data.length) {
      const n = writeSync(fd, data, offset, data.length - offset);
      if (n <= 0) {
        throw new Error(`short write persisting ${name}`);
      }
      offset += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeTextExclusive(root: string, name: string, data: string): void {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;
  const fd = openSync(path.join(root, name), flags, 0o644);
  try {
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A bundle whose `manifest.json` and `candidate.patch` are durable but whose `COMPLETE` marker is
 * not written yet (TBX-R27 two-phase finalization). `acceptance reproduce` rejects it as
 * `BUNDLE_INCOMPLETE` until `complete()` runs. The bundle directory descriptor stays held until
 * `complete()` or `close()`, so the marker lands in the directory the artifacts were written to.
 */
export interface PendingTargetBoundBundle {
  readonly dir: string;
  /** Writes `COMPLETE` (temp + rename) through the held directory descriptor, then closes it. */
  complete(): void;
  /** Releases the held descriptors without writing `COMPLETE`. Idempotent. */
  close(): void;
}

/**
 * Phase one of TBX-R27: exclusively creates `dir` through the parent descriptor and writes the
 * patch and manifest, fsynced, without the `COMPLETE` marker.
 */
export function writeTargetBoundBundleArtifacts(
  dir: string,
  bundle: TargetBoundAcceptanceBundle,
  patchBytes: Buffer,
  heldParentFd?: number,
): PendingTargetBoundBundle {
  const resolved = path.resolve(dir);
  const parent = path.dirname(resolved);
  const ownsParent = heldParentFd === undefined;
  const parentFd = heldParentFd ?? openSync(parent, DIRECTORY_NOFOLLOW_FLAGS);
  let dirFd: number | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      if (dirFd !== undefined) closeSync(dirFd);
    } finally {
      if (ownsParent) closeSync(parentFd);
    }
  };
  try {
    const proc = `/proc/self/fd/${parentFd}`;
    if (!ownsParent && !existsSync(proc)) {
      throw new Error(`bundle parent ${parent} cannot be written through its held descriptor`);
    }
    const parentPath = ownsParent ? pathThroughFd(parentFd, parent) : proc;
    const heldParent = realpathSync(parentPath);
    if (heldParent !== parent) {
      throw new Error(`bundle parent ${parent} now resolves to ${heldParent}`);
    }
    const bundleName = path.basename(resolved);
    const created = path.join(parentPath, bundleName);
    mkdirSync(created, 0o700);
    dirFd = openSync(created, DIRECTORY_NOFOLLOW_FLAGS);
    if (typeof process.getuid === 'function' && fstatSync(dirFd).uid !== process.getuid()) {
      throw new Error(`bundle directory ${resolved} is not owned by this user`);
    }
    const root = pathThroughFd(dirFd, realpathSync(resolved));
    writeBufferExclusive(root, TARGET_BOUND_PATCH_NAME, patchBytes);
    writeTextExclusive(root, TARGET_BOUND_MANIFEST_NAME, `${JSON.stringify(bundle, null, 2)}\n`);
    fsyncSync(dirFd);
    assertBundleBound(parentFd, parent, bundleName, dirFd);
    fsyncSync(parentFd);
  } catch (err) {
    close();
    throw err;
  }
  const heldDirFd = dirFd;
  const bundleName = path.basename(resolved);
  return {
    dir: resolved,
    complete: () => {
      if (closed) throw new Error(`bundle ${resolved} is already closed`);
      try {
        // Re-check the binding first, so a bundle moved while publication was awaited never
        // receives the marker.
        assertBundleBound(parentFd, parent, bundleName, heldDirFd);
        const root = pathThroughFd(heldDirFd, realpathSync(resolved));
        const markerTmp = `${TARGET_BOUND_COMPLETE_MARKER}.tmp`;
        const marker = path.join(root, TARGET_BOUND_COMPLETE_MARKER);
        writeTextExclusive(root, markerTmp, `${TargetBoundBundleSchemaVersion}\n`);
        renameSync(path.join(root, markerTmp), marker);
        try {
          fsyncSync(heldDirFd);
          assertBundleBound(parentFd, parent, bundleName, heldDirFd);
          fsyncSync(parentFd);
        } catch (err) {
          // A failed finalization never leaves a replayable COMPLETE behind (removed through the
          // held descriptor, so it reaches the bundle wherever it now is).
          try {
            unlinkSync(marker);
            fsyncSync(heldDirFd);
          } catch (cleanupErr) {
            throw new Error(`finalizing ${resolved} failed and its COMPLETE marker could not be removed`, {
              cause: new AggregateError([err, cleanupErr]),
            });
          }
          throw err;
        }
      } finally {
        close();
      }
    },
    close,
  };
}

export function persistTargetBoundBundleExclusive(
  dir: string,
  bundle: TargetBoundAcceptanceBundle,
  patchBytes: Buffer,
  heldParentFd?: number,
): void {
  writeTargetBoundBundleArtifacts(dir, bundle, patchBytes, heldParentFd).complete();
}

const COMPLETE_BYTES = `${TargetBoundBundleSchemaVersion}\n`;
const READ_FILE_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | (fsConstants.O_NONBLOCK ?? 0);

function readBoundedFromOpenedDir(
  dirFd: number,
  dir: string,
  name: string,
  maxBytes: number,
  errorCode: 'BUNDLE_INCOMPLETE' | 'BUNDLE_INVALID',
): Buffer {
  const leaf = path.join(pathThroughFd(dirFd, dir), name);
  let fd: number;
  try {
    fd = openSync(leaf, READ_FILE_FLAGS);
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
    if (code === 'ELOOP' || code === 'ENXIO') {
      throw new ObservedFixtureError(errorCode, `${name} is not a regular file`);
    }
    throw new ObservedFixtureError('BUNDLE_INCOMPLETE', `bundle is missing ${name}: ${dir}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ObservedFixtureError(errorCode, `${name} is not a regular file`);
    }
    if (st.size > maxBytes) {
      throw new ObservedFixtureError(errorCode, `${name} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n === 0) {
        throw new ObservedFixtureError('BUNDLE_INCOMPLETE', `${name} bytes truncated`);
      }
      offset += n;
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

function peekCompleteMarkerFromOpened(dirFd: number, dir: string): string | undefined {
  const expectedSize = Buffer.byteLength(COMPLETE_BYTES, 'utf8');
  let fd: number | undefined;
  try {
    const leaf = path.join(pathThroughFd(dirFd, dir), TARGET_BOUND_COMPLETE_MARKER);
    fd = openSync(leaf, READ_FILE_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size !== expectedSize) return undefined;
    const buf = Buffer.allocUnsafe(expectedSize);
    const n = readSync(fd, buf, 0, expectedSize, 0);
    if (n !== expectedSize) return undefined;
    return buf.toString('utf8') === COMPLETE_BYTES ? TargetBoundBundleSchemaVersion : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

export function peekTargetBoundCompleteMarker(dir: string): string | undefined {
  let dirFd: number | undefined;
  try {
    dirFd = openSync(dir, DIRECTORY_NOFOLLOW_FLAGS);
    return peekCompleteMarkerFromOpened(dirFd, dir);
  } catch {
    return undefined;
  } finally {
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {
        // already closed
      }
    }
  }
}

export function readPersistedTargetBoundBundle(dir: string): {
  readonly bundle: TargetBoundAcceptanceBundle;
  readonly patchBytes: Buffer;
} {
  let dirFd: number;
  try {
    dirFd = openSync(dir, DIRECTORY_NOFOLLOW_FLAGS);
  } catch {
    throw new ObservedFixtureError('BUNDLE_INCOMPLETE', `bundle is missing ${TARGET_BOUND_COMPLETE_MARKER}: ${dir}`);
  }
  try {
    if (peekCompleteMarkerFromOpened(dirFd, dir) !== TargetBoundBundleSchemaVersion) {
      throw new ObservedFixtureError('BUNDLE_INCOMPLETE', `bundle is missing ${TARGET_BOUND_COMPLETE_MARKER}: ${dir}`);
    }
    const manifestBuf = readBoundedFromOpenedDir(
      dirFd,
      dir,
      TARGET_BOUND_MANIFEST_NAME,
      MAX_TARGET_BOUND_BUNDLE_MANIFEST_BYTES,
      'BUNDLE_INCOMPLETE',
    );
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(manifestBuf.toString('utf8')) as unknown;
    } catch {
      throw new ObservedFixtureError('BUNDLE_INVALID', `${TARGET_BOUND_MANIFEST_NAME} is not valid JSON`);
    }
    const parsed = TargetBoundBundleSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new ObservedFixtureError('BUNDLE_INVALID', 'target-bound bundle manifest is invalid', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    const bundle = parsed.data as unknown as TargetBoundAcceptanceBundle;
    if (bundle.requiredChecksDigest !== computeRequiredChecksDigest(bundle.requiredChecks)) {
      throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle requiredChecksDigest does not match requiredChecks');
    }

    const patchBytes = readBoundedFromOpenedDir(
      dirFd,
      dir,
      TARGET_BOUND_PATCH_NAME,
      MAX_TARGET_BOUND_BUNDLE_PATCH_BYTES,
      'BUNDLE_INVALID',
    );
    if (patchBytes.length !== bundle.candidatePatch.byteLength || sha256Hex(patchBytes) !== bundle.candidatePatch.sha256) {
      throw new ObservedFixtureError('BUNDLE_INVALID', `${TARGET_BOUND_PATCH_NAME} does not match bundle metadata`);
    }
    return { bundle, patchBytes };
  } finally {
    try {
      closeSync(dirFd);
    } catch {
      // already closed
    }
  }
}

export interface TargetBoundReproductionInput {
  readonly bundleDir: string;
  readonly approvalPath: string;
  readonly allowRoMountDrift?: boolean;
  readonly sandbox?: SandboxAdapter;
  readonly timeoutMs?: number;
  readonly extraRoBinds?: readonly SandboxReadOnlyMount[];
  readonly safeEnv?: Readonly<Record<string, string | undefined>>;
  readonly recorderInvoker?: (fixture: Record<string, unknown>) => Promise<RecorderInvocation>;
}

export interface TargetBoundReproductionOutput {
  readonly schemaVersion: typeof TargetBoundBundleSchemaVersion;
  readonly approvalId: string;
  readonly manifestHash: string;
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly candidateTree: string;
  readonly candidateCommit: string;
  readonly roMountsProvenance: {
    readonly recorded: string;
    readonly live: string;
    readonly drifted: boolean;
    readonly driftAllowed: boolean;
  };
  readonly outcomes: ObservedCheckOutcome[];
  readonly recorder: RecorderInvocation | null;
  readonly decision: { readonly accepted: boolean; readonly reasons: string[] };
  readonly verdict: 'verified' | 'verification-rejected';
  readonly reproduction: { readonly argv: string[] };
}

export async function reproduceTargetBoundBundle(
  input: TargetBoundReproductionInput,
): Promise<TargetBoundReproductionOutput> {
  const resolvedBundleDir = path.resolve(input.bundleDir);
  const resolvedApprovalPath = path.resolve(input.approvalPath);
  const allowRoMountDrift = input.allowRoMountDrift === true;

  const { bundle, patchBytes } = readPersistedTargetBoundBundle(resolvedBundleDir);
  const approval = await verifyTargetBoundApprovalForReproduce(resolvedApprovalPath);

  if (bundle.approvalId !== approval.approvalId) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle approvalId does not match supplied approval', {
      bundleApprovalId: bundle.approvalId,
      approvalId: approval.approvalId,
    });
  }
  if (bundle.manifestHash !== approval.manifestHash) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle manifestHash does not match supplied approval', {
      bundleManifestHash: bundle.manifestHash,
      approvalManifestHash: approval.manifestHash,
    });
  }
  if (bundle.targetRepository !== approval.manifest.targetRepository) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle targetRepository does not match supplied approval');
  }
  if (bundle.baseSha !== approval.manifest.baseSha) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle baseSha does not match supplied approval');
  }
  if (canonicalJson(bundle.allowedPaths) !== canonicalJson(approval.manifest.allowedPaths)) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle allowedPaths do not match supplied approval');
  }
  if (canonicalJson(bundle.roMounts.paths) !== canonicalJson(approval.manifest.roMounts)) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle roMounts do not match supplied approval');
  }
  if (
    bundle.requiredChecksDigest !== approval.manifest.requiredChecksDigest ||
    canonicalJson(bundle.requiredChecks) !== canonicalJson(approval.manifest.requiredChecks)
  ) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'bundle requiredChecks do not match supplied approval');
  }

  if (patchBytes.length > 0) {
    assertPatchTouchesOnlyAllowedPaths(patchBytes, approval.manifest.allowedPaths);
  }

  validateTargetBoundBaseSha(approval.manifest.targetRepository, approval.manifest.baseSha);
  validateTargetBoundRoMounts(approval.manifest.targetRepository, approval.manifest.roMounts);
  const liveDigest = computeRoMountsProvenanceDigest(
    approval.manifest.targetRepository,
    approval.manifest.roMounts,
  );
  const drifted = liveDigest !== bundle.roMounts.provenanceDigest;
  if (drifted && !allowRoMountDrift) {
    throw new ObservedFixtureError(
      'RO_MOUNT_DRIFT',
      'roMounts content drifted since bundle creation; pass --allow-ro-mount-drift to override',
      { recorded: bundle.roMounts.provenanceDigest, live: liveDigest },
    );
  }

  const verification = await verifyTargetBoundPatch({
    targetRepository: approval.manifest.targetRepository,
    baseSha: approval.manifest.baseSha,
    allowedPaths: approval.manifest.allowedPaths,
    requiredChecks: approval.manifest.requiredChecks,
    roMounts: approval.manifest.roMounts,
    candidatePatch: patchBytes,
    sandbox: input.sandbox ?? new BwrapSandboxAdapter(),
    timeoutMs: input.timeoutMs ?? approval.manifest.actionTimeoutMs,
    ...(input.extraRoBinds !== undefined ? { extraRoBinds: input.extraRoBinds } : {}),
    ...(input.safeEnv !== undefined ? { safeEnv: input.safeEnv } : {}),
    ...(input.recorderInvoker !== undefined ? { recorderInvoker: input.recorderInvoker } : {}),
  });

  if (verification.candidateTree !== bundle.candidateTree || verification.candidateCommit !== bundle.candidateCommit) {
    const earlyReasonsSuffix =
      verification.candidateTree === '' && verification.decision.reasons.length > 0
        ? ` (verification rejected before tree materialization: ${verification.decision.reasons.join('; ')})`
        : '';
    throw new ObservedFixtureError(
      'BUNDLE_INVALID',
      `reproduced candidateTree or candidateCommit does not match recorded bundle${earlyReasonsSuffix}`,
      {
        expectedTree: bundle.candidateTree,
        actualTree: verification.candidateTree,
        expectedCommit: bundle.candidateCommit,
        actualCommit: verification.candidateCommit,
        ...(verification.decision.reasons.length > 0 ? { reasons: verification.decision.reasons } : {}),
      },
    );
  }

  const argv = ['acceptance', 'reproduce', resolvedBundleDir, '--approval', resolvedApprovalPath];
  if (allowRoMountDrift) argv.push('--allow-ro-mount-drift');

  return {
    schemaVersion: TargetBoundBundleSchemaVersion,
    approvalId: approval.approvalId,
    manifestHash: approval.manifestHash,
    targetRepository: approval.manifest.targetRepository,
    baseSha: approval.manifest.baseSha,
    candidateTree: verification.candidateTree,
    candidateCommit: verification.candidateCommit,
    roMountsProvenance: {
      recorded: bundle.roMounts.provenanceDigest,
      live: liveDigest,
      drifted,
      driftAllowed: allowRoMountDrift,
    },
    outcomes: verification.outcomes,
    recorder: verification.recorder,
    decision: verification.decision,
    verdict: verification.accepted ? 'verified' : 'verification-rejected',
    reproduction: { argv },
  };
}

export async function runTargetBoundReproduce(
  argv: string[],
  options?: { sandbox?: SandboxAdapter },
): Promise<{ json: boolean; output: TargetBoundReproductionOutput }> {
  let json = false;
  let allowRoMountDrift = false;
  let approvalPath: string | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--allow-ro-mount-drift') {
      allowRoMountDrift = true;
      continue;
    }
    if (arg === '--approval') {
      const next = argv[i + 1];
      if (next === undefined || next === '') {
        throw new CliUsageError('acceptance reproduce --approval requires a file path');
      }
      approvalPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--approval=')) {
      const value = arg.slice('--approval='.length);
      if (value === '') {
        throw new CliUsageError('acceptance reproduce --approval requires a file path');
      }
      approvalPath = value;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(`unknown flag for target-bound acceptance reproduce: ${arg}`);
    }
    positionals.push(arg);
  }

  if (positionals.length !== 1) {
    throw new CliUsageError(
      'acceptance reproduce <bundle-dir> --approval <approval.json> [--allow-ro-mount-drift] [--json]',
    );
  }
  if (approvalPath === undefined) {
    throw new CliUsageError('target-bound acceptance reproduce requires --approval <approval.json>');
  }

  const output = await reproduceTargetBoundBundle({
    bundleDir: positionals[0]!,
    approvalPath,
    allowRoMountDrift,
    ...(options?.sandbox !== undefined ? { sandbox: options.sandbox } : {}),
  });
  return { json, output };
}
