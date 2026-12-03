export {
  TARGET_BOUND_MAX_ATTEMPTS,
  TARGET_BOUND_MANIFEST_DEFAULTS,
  TargetBoundManifestSchema,
  TargetBoundManifestSchemaVersion,
  TargetBoundProtocolId,
  TargetBoundRequiredCheckSchema,
  assertTargetBoundToolsAllowed,
  buildTargetBoundManifest,
  computeRequiredChecksDigest,
  computeTargetBoundManifestHash,
  couldDirectoryContainAllowedPaths,
  isPathAllowed,
  normalizeAllowedPath,
  normalizeCheckCwd,
  normalizeRoMountPath,
  resolveCanonicalTargetRepository,
  validateTargetBoundRoMounts,
  type TargetBoundManifest,
  type TargetBoundManifestInputs,
  type TargetBoundRequiredCheck,
} from './manifest';

export {
  INHERITED_GIT_ENV_VARS,
  REPRODUCIBLE_TARGET_BOUND_AUTHOR,
  REPRODUCIBLE_TARGET_BOUND_DATE,
  REPRODUCIBLE_TARGET_BOUND_EMAIL,
  TARGET_BOUND_GIT_ENV,
  assertSourceCanaryIntact,
  buildTargetBoundGitEnv,
  captureSourceCanary,
  createDeterministicCandidateCommit,
  isSourceCanaryIntact,
  materializeDetachedBaseCheckout,
  resolveTargetRepoIdentity,
  runTargetBoundGit,
  runTargetBoundGitBuffer,
  validateTargetBoundBaseSha,
  type GitBufferResult,
  type GitCommandResult,
  type IsolatedCheckoutHandle,
  type MaterializeCheckoutInput,
  type TargetSourceCanary,
  type TargetSourceIdentity,
} from './checkout';

export {
  DEFAULT_MAX_ALLOWED_FILE_BYTES,
  DEFAULT_MAX_CANDIDATE_PATCH_BYTES,
  assertPatchTouchesOnlyAllowedPaths,
  extractFilteredCandidatePatch,
  type ExtractCandidatePatchInput,
  type ExtractedCandidatePatch,
  type UnsafeAllowedEntryKind,
} from './patch-extractor';

export {
  buildTargetBoundRecorderFixture,
  computeRoMountsProvenanceDigest,
  invokeTargetBoundRecorder,
  observeTargetBoundCheckout,
  type ObserveTargetBoundCheckoutInput,
  type RoMountsProvenance,
  type TargetBoundObservationResult,
} from './observer';

export {
  verifyTargetBoundPatch,
  type TargetBoundVerificationInput,
  type TargetBoundVerificationResult,
} from './verifier';

export {
  MAX_TARGET_BOUND_BUNDLE_MANIFEST_BYTES,
  MAX_TARGET_BOUND_BUNDLE_PATCH_BYTES,
  TARGET_BOUND_COMPLETE_MARKER,
  TARGET_BOUND_ENGINE_SOURCES,
  TARGET_BOUND_MANIFEST_NAME,
  TARGET_BOUND_PATCH_NAME,
  TargetBoundBundleSchemaVersion,
  buildTargetBoundBundle,
  peekTargetBoundCompleteMarker,
  persistTargetBoundBundleExclusive,
  readPersistedTargetBoundBundle,
  reproduceTargetBoundBundle,
  runTargetBoundReproduce,
  targetBoundImplementationRevision,
  targetBoundSourceDigest,
  writeTargetBoundBundleArtifacts,
  type BuildTargetBoundBundleInput,
  type TargetBoundAcceptanceBundle,
  type TargetBoundAttemptRecord,
  type TargetBoundReproductionInput,
  type PendingTargetBoundBundle,
  type TargetBoundReproductionOutput,
} from './bundle';

export {
  assertCandidateRefAbsent,
  candidateRefName,
  publishCandidateBranch,
  rollbackCandidateBranch,
  type PublishCandidateBranchInput,
  type PublishCandidateBranchResult,
} from './branch-publisher';

export {
  preflightTargetBoundRun,
  TargetBoundPostConsumptionError,
  type PreflightTargetBoundRunInput,
  type PreflightTargetBoundRunResult,
} from './preflight';
