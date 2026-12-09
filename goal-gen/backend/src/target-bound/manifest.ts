/**
 * Target-bound real-run manifest (`yellow-goal/target-bound-manifest/v1`, TBX-R5, R8, R9, R13).
 *
 * Pure schema, path/check normalization, deterministic manifestHash, read-only mount validation,
 * and SandboxPreflightProof-gated tool checks. Never spawns subprocesses and never imports
 * executors or orchestrators.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { RepositoryGoalRequest } from '../contracts/request';
import {
  ACTION_TIMEOUT_MS,
  DEFAULT_EXECUTOR_MODEL,
  MAX_BUDGET_USD,
  REAL_RUN_ACTION_TIMEOUT_MS,
  REAL_RUN_WALL_CLOCK_MS,
  RUN_WALL_CLOCK_MS,
} from '../orchestrator/guardrails';
import { canonicalJson } from '../packs/canonical-json';
import { sha256Hex } from '../packets/checksums';
import { isSandboxPreflightProof } from '../sandbox/types';
import { RunApprovalError } from '../cli/errors';
import { permissionProfileAllowsTargetWrite } from '../intake/permission-profiles';
import { isSameOrInside, RUN_APPROVAL_MAX_EXPIRY_MINUTES } from '../cli/run-manifest';

export const TargetBoundManifestSchemaVersion = 'yellow-goal/target-bound-manifest/v1' as const;
export const TargetBoundProtocolId = 'yellow-goal/provider-protocol/v3' as const;
export const TARGET_BOUND_MAX_ATTEMPTS = 3;

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const TOOL_RULE = /^[A-Za-z][A-Za-z0-9_]*(\([\x20-\x27\x2a-\x7e]*\))?$/;

const ToolNameSchema = z.string().regex(TOOL_RULE, 'expected a tool name like Edit, Read, or Bash');

const CanonicalPathSchema = z
  .string()
  .refine(
    (value) => path.isAbsolute(value) && path.resolve(value) === value && path.parse(value).root !== value,
    'must be an absolute canonical path that is not a filesystem root',
  );

const EvidenceDestinationsSchema = z
  .object({ bundleDir: CanonicalPathSchema, spendLedgerPath: CanonicalPathSchema })
  .strict();

function hasDotGitSegment(segments: readonly string[]): boolean {
  return segments.some((seg) => seg.toLowerCase() === '.git');
}

function stripLeadingDotSlash(raw: string): string {
  let current = raw;
  while (current.startsWith('./')) {
    current = current.slice(2);
  }
  return current;
}

function trimTrailingSlashes(raw: string): string {
  let current = raw;
  while (current.length > 1 && current.endsWith('/')) {
    current = current.slice(0, -1);
  }
  return current;
}

export function normalizeAllowedPath(raw: string): string {
  const stripped = trimTrailingSlashes(stripLeadingDotSlash(raw.trim()));
  return stripped;
}

function matchLiteralWithQuestion(text: string, offset: number, pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    const p = pattern[i]!;
    if (p !== '?' && p !== text[offset + i]) {
      return false;
    }
  }
  return true;
}

function findMiddlePart(text: string, from: number, end: number, part: string): number {
  const maxStart = end - part.length;
  if (from > maxStart) return -1;

  if (!part.includes('?')) {
    const found = text.indexOf(part, from);
    return found !== -1 && found <= maxStart ? found : -1;
  }

  let firstLiteral = -1;
  let lastLiteral = -1;
  for (let i = 0; i < part.length; i += 1) {
    if (part[i] !== '?') {
      if (firstLiteral === -1) firstLiteral = i;
      lastLiteral = i;
    }
  }
  if (firstLiteral === -1) {
    return from;
  }

  const firstCh = part[firstLiteral]!;
  const lastCh = part[lastLiteral]!;
  for (let idx = from; idx <= maxStart; idx += 1) {
    if (text[idx + firstLiteral] !== firstCh || text[idx + lastLiteral] !== lastCh) {
      continue;
    }
    if (matchLiteralWithQuestion(text, idx, part)) {
      return idx;
    }
  }
  return -1;
}

function matchSegmentGlob(segment: string, pattern: string): boolean {
  if (!pattern.includes('*')) {
    if (segment.length !== pattern.length) return false;
    return matchLiteralWithQuestion(segment, 0, pattern);
  }

  const parts = pattern.split(/\*+/);
  const prefix = parts[0]!;
  const suffix = parts[parts.length - 1]!;
  if (prefix.length + suffix.length > segment.length) {
    return false;
  }
  if (!matchLiteralWithQuestion(segment, 0, prefix)) {
    return false;
  }
  const end = segment.length - suffix.length;
  if (!matchLiteralWithQuestion(segment, end, suffix)) {
    return false;
  }

  let pos = prefix.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    if (part.length === 0) continue;
    const found = findMiddlePart(segment, pos, end, part);
    if (found === -1) {
      return false;
    }
    pos = found + part.length;
  }
  return true;
}

function collapseDoubleStarSegments(segments: readonly string[]): string[] {
  const collapsed: string[] = [];
  for (const seg of segments) {
    if (seg === '**' && collapsed[collapsed.length - 1] === '**') {
      continue;
    }
    collapsed.push(seg);
  }
  return collapsed;
}

function matchGlobPattern(relPath: string, pattern: string): boolean {
  const pathSegs = relPath.split('/');
  const patSegs = collapseDoubleStarSegments(pattern.split('/'));
  const P = pathSegs.length;
  const Q = patSegs.length;

  let dp = new Uint8Array(Q + 1);
  let curr = new Uint8Array(Q + 1);
  dp[Q] = 1;
  for (let pi = Q - 1; pi >= 0; pi -= 1) {
    if (patSegs[pi] === '**') {
      if (pi === Q - 1) {
        dp[pi] = pi === 0 ? 1 : 0;
      } else {
        dp[pi] = dp[pi + 1]!;
      }
    }
  }

  for (let di = P - 1; di >= 0; di -= 1) {
    curr.fill(0);
    const seg = pathSegs[di]!;
    for (let pi = Q - 1; pi >= 0; pi -= 1) {
      const pat = patSegs[pi]!;
      if (pat === '**') {
        curr[pi] = pi === Q - 1 ? 1 : curr[pi + 1]! | dp[pi]!;
      } else if (dp[pi + 1] && matchSegmentGlob(seg, pat)) {
        curr[pi] = 1;
      }
    }
    const tmp = dp;
    dp = curr;
    curr = tmp;
  }

  return dp[0] === 1;
}

function matchesSingleAllowedPattern(relPath: string, pattern: string): boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return relPath === pattern || relPath.startsWith(`${pattern}/`);
  }
  return matchGlobPattern(relPath, pattern);
}

function isValidRelativeAllowedPath(value: string): boolean {
  if (value === '' || value === '.' || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  const segments = value.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  if (hasDotGitSegment(segments)) {
    return false;
  }
  if (value === '*' || value === '**' || value.startsWith('*/') || value.startsWith('**/')) {
    return false;
  }
  if (matchesSingleAllowedPattern('.git', value) || matchesSingleAllowedPattern('.git/config', value)) {
    return false;
  }
  return true;
}

const AllowedPathSchema = z
  .string()
  .refine(isValidRelativeAllowedPath, 'must be a normalized relative path not matching .git or bare wildcards');

export function normalizeRoMountPath(raw: string): string {
  return trimTrailingSlashes(stripLeadingDotSlash(raw.trim()));
}

/**
 * True when two normalized relative POSIX paths overlap as identical paths,
 * ancestor/descendant, or parent/child (used to detect roMount masking).
 */
export function doRelativePathsOverlap(a: string, b: string): boolean {
  const normA = trimTrailingSlashes(stripLeadingDotSlash(a));
  const normB = trimTrailingSlashes(stripLeadingDotSlash(b));
  if (normA === '' || normB === '') return false;
  return normA === normB || normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

function isValidRelativeRoMount(value: string): boolean {
  if (value === '' || value === '.' || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  const segments = value.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  if (hasDotGitSegment(segments)) {
    return false;
  }
  return true;
}

const RoMountRelPathSchema = z
  .string()
  .refine(isValidRelativeRoMount, 'must be a normalized relative path inside targetRepository excluding .git');

export function normalizeCheckCwd(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '.' || trimmed === './') return '.';
  const normalized = trimTrailingSlashes(stripLeadingDotSlash(trimmed));
  return normalized === '' ? '.' : normalized;
}

function isValidCheckCwd(value: string): boolean {
  if (value === '.') return true;
  if (value === '' || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  const segments = value.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  if (hasDotGitSegment(segments)) {
    return false;
  }
  return true;
}

export const TargetBoundRequiredCheckSchema = z
  .object({
    id: z.string().min(1),
    command: z
      .string()
      .min(1)
      .refine((v) => v.trim().length > 0, 'command must not be blank')
      .refine((v) => !v.includes('\0'), 'command must not contain NUL bytes'),
    cwd: z.string().refine(isValidCheckCwd, 'cwd must be "." or a safe relative directory'),
  })
  .strict();

export type TargetBoundRequiredCheck = z.infer<typeof TargetBoundRequiredCheckSchema>;

export const TargetBoundManifestSchema = z
  .object({
    schemaVersion: z.literal(TargetBoundManifestSchemaVersion),
    engineVersion: z.string().min(1),
    protocolId: z.literal(TargetBoundProtocolId),
    targetRepository: CanonicalPathSchema,
    baseSha: z.string().regex(HEX40, 'baseSha must be a 40-character lowercase hex commit OID'),
    requestHash: z.string().regex(HEX64),
    milestonePrompt: z.string().min(1),
    promptDigest: z.string().regex(HEX64),
    allowedPaths: z.array(AllowedPathSchema).min(1),
    requiredChecks: z.array(TargetBoundRequiredCheckSchema).min(1),
    requiredChecksDigest: z.string().regex(HEX64),
    roMounts: z.array(RoMountRelPathSchema),
    maxAttempts: z.number().int().min(1).max(TARGET_BOUND_MAX_ATTEMPTS),
    model: z.string().regex(MODEL_NAME),
    permissionMode: z.literal('acceptEdits'),
    allowedTools: z.array(ToolNameSchema).min(1),
    disallowedTools: z.array(ToolNameSchema),
    maxTurns: z.number().int().positive(),
    caps: z.object({ perActionUsd: z.number().positive(), totalUsd: z.number().positive() }).strict(),
    actionTimeoutMs: z.number().int().positive(),
    runWallClockMs: z.number().int().positive(),
    authMode: z.enum(['subscription', 'api-key']),
    expiresInMinutes: z.number().int().min(1).max(RUN_APPROVAL_MAX_EXPIRY_MINUTES),
    evidence: EvidenceDestinationsSchema,
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (manifest.promptDigest !== sha256Hex(manifest.milestonePrompt)) {
      ctx.addIssue({ code: 'custom', path: ['promptDigest'], message: 'promptDigest does not match milestonePrompt' });
    }
    if (manifest.requiredChecksDigest !== computeRequiredChecksDigest(manifest.requiredChecks)) {
      ctx.addIssue({
        code: 'custom',
        path: ['requiredChecksDigest'],
        message: 'requiredChecksDigest does not match requiredChecks',
      });
    }
    const seenIds = new Set<string>();
    for (const check of manifest.requiredChecks) {
      if (seenIds.has(check.id)) {
        ctx.addIssue({ code: 'custom', path: ['requiredChecks'], message: `duplicate required check id: ${check.id}` });
      }
      seenIds.add(check.id);
    }
    if (manifest.caps.totalUsd > MAX_BUDGET_USD) {
      ctx.addIssue({ code: 'custom', path: ['caps', 'totalUsd'], message: `must be <= ${MAX_BUDGET_USD}` });
    }
    if (manifest.caps.perActionUsd > manifest.caps.totalUsd) {
      ctx.addIssue({ code: 'custom', path: ['caps', 'perActionUsd'], message: 'must be <= caps.totalUsd' });
    }
    if (manifest.actionTimeoutMs > ACTION_TIMEOUT_MS) {
      ctx.addIssue({ code: 'custom', path: ['actionTimeoutMs'], message: `must be <= ${ACTION_TIMEOUT_MS}` });
    }
    if (manifest.runWallClockMs > RUN_WALL_CLOCK_MS) {
      ctx.addIssue({ code: 'custom', path: ['runWallClockMs'], message: `must be <= ${RUN_WALL_CLOCK_MS}` });
    }
    const { bundleDir, spendLedgerPath } = manifest.evidence;
    if (isSameOrInside(bundleDir, spendLedgerPath) || isSameOrInside(spendLedgerPath, bundleDir)) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidence'],
        message: 'bundleDir and spendLedgerPath must be separate paths, neither inside the other',
      });
    }
    if (isSameOrInside(bundleDir, manifest.targetRepository)) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidence', 'bundleDir'],
        message: 'bundleDir must not be inside targetRepository',
      });
    }
    if (isSameOrInside(spendLedgerPath, manifest.targetRepository)) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidence', 'spendLedgerPath'],
        message: 'spendLedgerPath must not be inside targetRepository',
      });
    }
    const overlap = manifest.allowedTools.filter((tool) => manifest.disallowedTools.includes(tool));
    if (overlap.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['disallowedTools'],
        message: `tools both allowed and disallowed: ${overlap.join(', ')}`,
      });
    }
  });

export type TargetBoundManifest = z.infer<typeof TargetBoundManifestSchema>;

export type TargetBoundManifestInputs = {
  engineVersion: string;
  request: RepositoryGoalRequest;
  baseSha: string;
  milestonePrompt?: string;
  allowedPaths: readonly string[];
  requiredChecks: readonly { id: string; command: string; cwd: string }[];
  roMounts?: readonly string[];
  maxAttempts?: number;
  allowedTools: readonly string[];
  maxTurns: number;
  perActionUsd: number;
  totalUsd: number;
  authMode: string;
  model?: string;
  disallowedTools?: readonly string[];
  actionTimeoutMs?: number;
  runWallClockMs?: number;
  expiresInMinutes?: number;
  bundleDir?: string;
  spendLedgerPath?: string;
};

export const TARGET_BOUND_MANIFEST_DEFAULTS = {
  model: DEFAULT_EXECUTOR_MODEL,
  disallowedTools: [] as readonly string[],
  roMounts: [] as readonly string[],
  maxAttempts: 1,
  actionTimeoutMs: REAL_RUN_ACTION_TIMEOUT_MS,
  runWallClockMs: REAL_RUN_WALL_CLOCK_MS,
  expiresInMinutes: RUN_APPROVAL_MAX_EXPIRY_MINUTES,
} as const;

function normalizeTools(tools: readonly string[]): string[] {
  return [...new Set(tools.map((tool) => tool.trim()))].sort();
}

function normalizeAllowedPaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map(normalizeAllowedPath))].sort();
}

function normalizeRoMounts(mounts: readonly string[]): string[] {
  return [...new Set(mounts.map(normalizeRoMountPath))].sort();
}

function normalizeRequiredChecks(
  checks: readonly { id: string; command: string; cwd: string }[],
): TargetBoundRequiredCheck[] {
  return checks.map((c) => ({
    id: c.id.trim(),
    command: c.command,
    cwd: normalizeCheckCwd(c.cwd),
  }));
}

export function computeRequiredChecksDigest(checks: readonly TargetBoundRequiredCheck[]): string {
  return sha256Hex(canonicalJson(checks));
}

export function computeTargetBoundManifestHash(manifest: TargetBoundManifest): string {
  return sha256Hex(canonicalJson(manifest));
}

export function resolveCanonicalTargetRepository(raw: string): string {
  if (raw === '' || raw.startsWith('-') || raw.includes('\0') || /:\/\//.test(raw) || raw.startsWith('git@')) {
    throw new RunApprovalError('MANIFEST_INVALID', `target.repository must be a local directory path, got '${raw}'`, {
      targetRepository: raw,
    });
  }
  const resolved = path.resolve(raw);
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
    if (!statSync(canonical).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch (err) {
    throw new RunApprovalError(
      'MANIFEST_INVALID',
      `target.repository '${raw}' is not an existing local directory: ${err instanceof Error ? err.message : String(err)}`,
      { targetRepository: raw },
    );
  }
  if (path.parse(canonical).root === canonical) {
    throw new RunApprovalError('MANIFEST_INVALID', 'target.repository must not be a filesystem root', {
      targetRepository: raw,
    });
  }
  return canonical;
}

function canonicalDestination(flag: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const absolute = path.resolve(raw);
  const parent = path.dirname(absolute);
  if (parent === absolute) {
    throw new RunApprovalError('MANIFEST_INVALID', `${flag} must not be a filesystem root`, { [flag]: raw });
  }
  try {
    return path.join(realpathSync(parent), path.basename(absolute));
  } catch (err) {
    throw new RunApprovalError(
      'MANIFEST_INVALID',
      `${flag} parent directory ${parent} cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
      { [flag]: raw },
    );
  }
}

/**
 * A target-bound run writes a candidate branch into `target.repository`, so the request must declare
 * the target writable, exactly as an executable request-to-run does (RR21): explicit
 * `constraints.allowTargetEdits: true`, no `readOnlyTarget: true`, and a permission profile that
 * permits target writes. Checked while the manifest is computed, so `run manifest`, `run approve`
 * and the v3 run all refuse before an approval is minted or read.
 */
export function assertTargetBoundRequestWritable(request: RepositoryGoalRequest): void {
  const constraints = request.constraints;
  if (constraints?.readOnlyTarget === true || constraints?.allowTargetEdits !== true) {
    throw new RunApprovalError(
      'MANIFEST_INVALID',
      "request constraints do not declare the target writable: a target-bound run requires 'constraints.allowTargetEdits: true' and no 'readOnlyTarget: true'",
      { field: 'constraints' },
    );
  }
  const profile = request.orchestration?.permissionProfile;
  if (profile === undefined || !permissionProfileAllowsTargetWrite(profile)) {
    throw new RunApprovalError(
      'MANIFEST_INVALID',
      profile === undefined
        ? "request has no 'orchestration.permissionProfile': a target-bound run requires a profile that permits target writes (e.g. 'implement')"
        : `permission profile '${profile}' forbids target writes and cannot be used for a target-bound run`,
      { field: 'orchestration.permissionProfile' },
    );
  }
}

export function buildTargetBoundManifest(inputs: TargetBoundManifestInputs): TargetBoundManifest {
  assertTargetBoundRequestWritable(inputs.request);
  const targetRepository = resolveCanonicalTargetRepository(inputs.request.target.repository);
  const milestonePrompt = inputs.milestonePrompt ?? inputs.request.intent.goal;
  const requiredChecks = normalizeRequiredChecks(inputs.requiredChecks);
  const candidate = {
    schemaVersion: TargetBoundManifestSchemaVersion,
    engineVersion: inputs.engineVersion,
    protocolId: TargetBoundProtocolId,
    targetRepository,
    baseSha: inputs.baseSha,
    requestHash: sha256Hex(canonicalJson(inputs.request)),
    milestonePrompt,
    promptDigest: sha256Hex(milestonePrompt),
    allowedPaths: normalizeAllowedPaths(inputs.allowedPaths),
    requiredChecks,
    requiredChecksDigest: computeRequiredChecksDigest(requiredChecks),
    roMounts: normalizeRoMounts(inputs.roMounts ?? TARGET_BOUND_MANIFEST_DEFAULTS.roMounts),
    maxAttempts: inputs.maxAttempts ?? TARGET_BOUND_MANIFEST_DEFAULTS.maxAttempts,
    model: inputs.model ?? TARGET_BOUND_MANIFEST_DEFAULTS.model,
    permissionMode: 'acceptEdits',
    allowedTools: normalizeTools(inputs.allowedTools),
    disallowedTools: normalizeTools(inputs.disallowedTools ?? TARGET_BOUND_MANIFEST_DEFAULTS.disallowedTools),
    maxTurns: inputs.maxTurns,
    caps: { perActionUsd: inputs.perActionUsd, totalUsd: inputs.totalUsd },
    actionTimeoutMs: inputs.actionTimeoutMs ?? TARGET_BOUND_MANIFEST_DEFAULTS.actionTimeoutMs,
    runWallClockMs: inputs.runWallClockMs ?? TARGET_BOUND_MANIFEST_DEFAULTS.runWallClockMs,
    authMode: inputs.authMode,
    expiresInMinutes: inputs.expiresInMinutes ?? TARGET_BOUND_MANIFEST_DEFAULTS.expiresInMinutes,
    evidence: {
      bundleDir: canonicalDestination('bundleDir', inputs.bundleDir),
      spendLedgerPath: canonicalDestination('spendLedgerPath', inputs.spendLedgerPath),
    },
  };
  const parsed = TargetBoundManifestSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new RunApprovalError('MANIFEST_INVALID', 'target-bound manifest inputs are out of range', {
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return parsed.data;
}

/**
 * Checks whether a normalized relative POSIX path `relPath` matches at least one approved entry
 * in `allowedPaths`, unconditionally forbidding `.git` and `.git/**` (case-insensitive).
 */
export function isPathAllowed(rawRelPath: string, allowedPaths: readonly string[]): boolean {
  const relPath = trimTrailingSlashes(stripLeadingDotSlash(rawRelPath));
  if (relPath === '' || relPath === '.' || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..') || hasDotGitSegment(segments)) {
    return false;
  }
  return allowedPaths.some((pattern) => {
    const norm = normalizeAllowedPath(pattern);
    if (!isValidRelativeAllowedPath(norm)) return false;
    return matchesSingleAllowedPattern(relPath, norm);
  });
}

function couldDirSegmentsMatchPatternPrefix(dirSegments: readonly string[], pattern: string): boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) {
    const patSegments = pattern.split('/');
    const minLen = Math.min(dirSegments.length, patSegments.length);
    for (let i = 0; i < minLen; i += 1) {
      if (dirSegments[i] !== patSegments[i]) return false;
    }
    return true;
  }

  const patSegs = collapseDoubleStarSegments(pattern.split('/'));
  const D = dirSegments.length;
  const Q = patSegs.length;
  let dp = new Uint8Array(Q + 1);
  let curr = new Uint8Array(Q + 1);
  dp.fill(1);

  for (let di = D - 1; di >= 0; di -= 1) {
    curr.fill(0);
    const seg = dirSegments[di]!;
    for (let pi = Q - 1; pi >= 0; pi -= 1) {
      const pat = patSegs[pi]!;
      if (pat === '**') {
        curr[pi] = curr[pi + 1]! | dp[pi]!;
      } else if (dp[pi + 1] && matchSegmentGlob(seg, pat)) {
        curr[pi] = 1;
      }
    }
    const tmp = dp;
    dp = curr;
    curr = tmp;
  }

  return dp[0] === 1;
}

/**
 * True if `dirRel` is itself allowed or could contain entries matching `allowedPaths`
 * (used to catch symlinked parent directories on allowed paths).
 */
export function couldDirectoryContainAllowedPaths(dirRel: string, allowedPaths: readonly string[]): boolean {
  const normDir = trimTrailingSlashes(stripLeadingDotSlash(dirRel));
  if (normDir === '' || normDir === '.' || hasDotGitSegment(normDir.split('/'))) return false;
  if (isPathAllowed(normDir, allowedPaths)) return true;
  if (isPathAllowed(`${normDir}/__probe__`, allowedPaths)) return true;
  const dirSegments = normDir.split('/');
  return allowedPaths.some((pattern) => {
    const normPattern = normalizeAllowedPath(pattern);
    if (!isValidRelativeAllowedPath(normPattern)) return false;
    return couldDirSegmentsMatchPatternPrefix(dirSegments, normPattern);
  });
}

/**
 * Validates manifest-declared `roMounts` on disk (TBX-R9): every intermediate and leaf segment
 * must exist, never traverse a symlink, never enter `.git`, and resolve inside `targetRepository`.
 */
export function validateTargetBoundRoMounts(targetRepository: string, roMounts: readonly string[]): void {
  let canonRepo: string;
  try {
    canonRepo = realpathSync(targetRepository);
    if (!statSync(canonRepo).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch (err) {
    throw new RunApprovalError(
      'RO_MOUNT_INVALID',
      `targetRepository '${targetRepository}' is not accessible: ${err instanceof Error ? err.message : String(err)}`,
      { targetRepository },
    );
  }

  for (const rawRel of roMounts) {
    const rel = normalizeRoMountPath(rawRel);
    if (!isValidRelativeRoMount(rel)) {
      throw new RunApprovalError('RO_MOUNT_INVALID', `invalid roMount path: ${rawRel}`, { path: rawRel });
    }
    const segments = rel.split('/');
    let cursor = canonRepo;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (seg.toLowerCase() === '.git') {
        throw new RunApprovalError('RO_MOUNT_INVALID', `roMount cannot reference .git: ${rel}`, { path: rel });
      }
      cursor = path.join(cursor, seg);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(cursor);
      } catch (err) {
        throw new RunApprovalError(
          'RO_MOUNT_INVALID',
          `roMount segment does not exist: ${cursor} (${err instanceof Error ? err.message : String(err)})`,
          { path: rel, segment: cursor },
        );
      }
      if (st.isSymbolicLink()) {
        throw new RunApprovalError('RO_MOUNT_INVALID', `roMount must not traverse a symlink: ${cursor}`, {
          path: rel,
          segment: cursor,
        });
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new RunApprovalError('RO_MOUNT_INVALID', `roMount intermediate segment is not a directory: ${cursor}`, {
          path: rel,
          segment: cursor,
        });
      }
      if (i === segments.length - 1 && !st.isDirectory() && !st.isFile()) {
        throw new RunApprovalError('RO_MOUNT_INVALID', `roMount leaf must be a regular file or directory: ${cursor}`, {
          path: rel,
          segment: cursor,
        });
      }
    }

    const expectedFull = path.join(canonRepo, rel);
    let resolvedFull: string;
    try {
      resolvedFull = realpathSync(expectedFull);
    } catch (err) {
      throw new RunApprovalError(
        'RO_MOUNT_INVALID',
        `roMount cannot be resolved: ${rel} (${err instanceof Error ? err.message : String(err)})`,
        { path: rel },
      );
    }
    if (resolvedFull !== expectedFull || !isSameOrInside(resolvedFull, canonRepo) || resolvedFull === canonRepo) {
      throw new RunApprovalError('RO_MOUNT_INVALID', `roMount resolves outside targetRepository: ${rel}`, {
        path: rel,
        resolvedFull,
      });
    }
  }
}

const TOOL_WITH_SPECIFIER = /^(?<tool>[A-Za-z][A-Za-z0-9_]*)\((?<specifier>.*)\)$/;
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
const DOT_GIT_SEGMENT = '.git';
const DOT_GIT_UPPER = '.GIT';

function parseCharClassMatcher(
  seg: string,
  openIndex: number,
): { nextIndex: number; matches: (ch: string) => boolean } | null {
  let j = openIndex + 1;
  let negated = false;
  if (j < seg.length && (seg[j] === '!' || seg[j] === '^')) {
    negated = true;
    j += 1;
  }

  const chars = new Set<string>();
  const ranges: Array<[number, number]> = [];
  let firstInClass = true;
  let closed = false;

  while (j < seg.length) {
    const c = seg[j]!;
    if (c === ']' && !firstInClass) {
      closed = true;
      j += 1;
      break;
    }
    firstInClass = false;

    let startChar: string;
    if (c === '\\') {
      if (j + 1 >= seg.length) {
        return null;
      }
      startChar = seg[j + 1]!;
      j += 2;
    } else {
      if (c === '[' && j + 1 < seg.length && (seg[j + 1] === ':' || seg[j + 1] === '=' || seg[j + 1] === '.')) {
        return null;
      }
      startChar = c;
      j += 1;
    }

    if (j < seg.length && seg[j] === '-' && j + 1 < seg.length && seg[j + 1] !== ']') {
      j += 1;
      let endChar: string;
      if (seg[j] === '\\') {
        if (j + 1 >= seg.length) {
          return null;
        }
        endChar = seg[j + 1]!;
        j += 2;
      } else {
        if (
          seg[j] === '[' &&
          j + 1 < seg.length &&
          (seg[j + 1] === ':' || seg[j + 1] === '=' || seg[j + 1] === '.')
        ) {
          return null;
        }
        endChar = seg[j]!;
        j += 1;
      }
      const startCode = startChar.charCodeAt(0);
      const endCode = endChar.charCodeAt(0);
      if (startCode > endCode) {
        return null;
      }
      ranges.push([startCode, endCode]);
    } else {
      chars.add(startChar);
    }
  }

  if (!closed) {
    return null;
  }

  const matches = (targetChar: string): boolean => {
    let inSet = chars.has(targetChar);
    if (!inSet) {
      const code = targetChar.charCodeAt(0);
      for (const [lo, hi] of ranges) {
        if (code >= lo && code <= hi) {
          inSet = true;
          break;
        }
      }
    }
    return negated ? !inSet : inSet;
  };

  return { nextIndex: j, matches };
}

const MAX_BRACE_EXPANSIONS = 64;
const MAX_BRACE_DEPTH = 16;

function expandBraceAlternatives(input: string, maxExpansions = MAX_BRACE_EXPANSIONS): string[] | null {
  let pos = 0;

  function parseSequence(stopAtBraceTokens: boolean, depth: number): string[] | null {
    if (depth > MAX_BRACE_DEPTH) {
      return null;
    }
    let results: string[] = [''];
    let literalStart = pos;

    const appendText = (text: string): void => {
      if (text.length === 0) return;
      results = results.map((prefix) => prefix + text);
    };

    while (pos < input.length) {
      const ch = input[pos]!;
      if (ch === '{') {
        appendText(input.slice(literalStart, pos));
        pos += 1;
        const groupChoices = parseBraceGroup(depth + 1);
        if (groupChoices === null) {
          return null;
        }
        if (results.length * groupChoices.length > maxExpansions) {
          return null;
        }
        const combined: string[] = [];
        for (const prefix of results) {
          for (const choice of groupChoices) {
            combined.push(prefix + choice);
          }
        }
        results = combined;
        literalStart = pos;
      } else if (ch === '}' || (stopAtBraceTokens && ch === ',')) {
        if (!stopAtBraceTokens) {
          return null;
        }
        appendText(input.slice(literalStart, pos));
        return results;
      } else {
        pos += 1;
      }
    }

    if (stopAtBraceTokens) {
      return null;
    }
    appendText(input.slice(literalStart, pos));
    return results;
  }

  function parseBraceGroup(depth: number): string[] | null {
    if (depth > MAX_BRACE_DEPTH) {
      return null;
    }
    const alternatives: string[] = [];
    while (true) {
      const altResults = parseSequence(true, depth);
      if (altResults === null) {
        return null;
      }
      for (const item of altResults) {
        alternatives.push(item);
        if (alternatives.length > maxExpansions) {
          return null;
        }
      }
      if (pos >= input.length) {
        return null;
      }
      const sep = input[pos]!;
      pos += 1;
      if (sep === '}') {
        return alternatives;
      }
    }
  }

  const expanded = parseSequence(false, 0);
  if (expanded === null || pos !== input.length) {
    return null;
  }
  return expanded;
}

function segmentCanMatchDotGit(seg: string): boolean {
  if (seg.toLowerCase() === DOT_GIT_SEGMENT) return true;
  if (seg === '*' || seg === '**') return false;
  if (!/[*?[\]{}\\]/.test(seg)) return false;
  if (seg.includes('{') || seg.includes('}')) {
    return true;
  }

  let dp: [boolean, boolean, boolean, boolean, boolean] = [true, false, false, false, false];
  let i = 0;

  while (i < seg.length) {
    const next: [boolean, boolean, boolean, boolean, boolean] = [false, false, false, false, false];
    const ch = seg[i]!;
    if (ch === '*') {
      while (i < seg.length && seg[i] === '*') {
        i += 1;
      }
      let reachable = false;
      for (let k = 0; k <= 4; k += 1) {
        if (dp[k]) reachable = true;
        next[k] = reachable;
      }
    } else if (ch === '?') {
      i += 1;
      next[0] = dp[0];
      for (let k = 1; k <= 4; k += 1) {
        next[k] = dp[k]! || dp[k - 1]!;
      }
    } else if (ch === '[') {
      const parsed = parseCharClassMatcher(seg, i);
      if (parsed === null) {
        return true;
      }
      i = parsed.nextIndex;
      for (let k = 1; k <= 4; k += 1) {
        if (
          dp[k - 1] &&
          (parsed.matches(DOT_GIT_SEGMENT[k - 1]!) || (k > 1 && parsed.matches(DOT_GIT_UPPER[k - 1]!)))
        ) {
          next[k] = true;
        }
      }
    } else {
      let lit: string;
      if (ch === '\\') {
        if (i + 1 >= seg.length) {
          return true;
        }
        lit = seg[i + 1]!;
        i += 2;
      } else {
        lit = ch;
        i += 1;
      }
      const lowerLit = lit.toLowerCase();
      for (let k = 1; k <= 4; k += 1) {
        if (dp[k - 1] && DOT_GIT_SEGMENT[k - 1] === lowerLit) {
          next[k] = true;
        }
      }
    }
    dp = next;
  }

  return dp[4];
}

function expandedWriteSpecifierTargetsDotGit(specifier: string): boolean {
  let normalized = specifier;
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  normalized = trimTrailingSlashes(normalized);
  if (normalized === '' || normalized === '.') {
    return true;
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return true;
  }
  if (hasDotGitSegment(segments)) {
    return true;
  }
  if (segments[0] === '*' || segments[0] === '**') {
    return true;
  }
  if (segments.some((seg) => segmentCanMatchDotGit(seg))) {
    return true;
  }
  const lowerNormalized = normalized.toLowerCase();
  return (
    matchesSingleAllowedPattern('.git', lowerNormalized) ||
    matchesSingleAllowedPattern('.git/config', lowerNormalized) ||
    matchesSingleAllowedPattern('.git/hooks/pre-commit', lowerNormalized)
  );
}

function checkSpecifierWithBraces(candidate: string): boolean {
  const expanded = expandBraceAlternatives(candidate);
  if (expanded === null) {
    return true;
  }
  return expanded.some((branch) => expandedWriteSpecifierTargetsDotGit(branch));
}

function writeToolSpecifierTargetsDotGit(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (/\\[{}]/.test(trimmed) || trimmed.endsWith('\\')) {
    return true;
  }
  if (checkSpecifierWithBraces(trimmed.replace(/\\/g, '/'))) {
    return true;
  }
  if (trimmed.includes('\\') && checkSpecifierWithBraces(trimmed.replace(/\\(.)/g, '$1'))) {
    return true;
  }
  return false;
}

/**
 * TBX-R5: Target-bound worker tools (including sandboxed `Bash`) are allowed ONLY behind a valid
 * `SandboxPreflightProof` returned by `SandboxAdapter.preflight()`. Never allowed unconfined.
 */
export function assertTargetBoundToolsAllowed(allowedTools: readonly string[], preflightProof: unknown): void {
  if (
    !isSandboxPreflightProof(preflightProof) ||
    !preflightProof.capabilities.userns ||
    !preflightProof.capabilities.pidns ||
    !preflightProof.capabilities.netns
  ) {
    throw new RunApprovalError(
      'SANDBOX_UNAVAILABLE',
      'target-bound worker tools (including Bash) require a valid SandboxPreflightProof with userns, pidns, and netns capabilities',
    );
  }
  if (allowedTools.length === 0) {
    throw new RunApprovalError('TOOLS_UNCONFINED', 'target-bound allowedTools must not be empty');
  }
  for (const rule of allowedTools) {
    if (!TOOL_RULE.test(rule)) {
      throw new RunApprovalError('TOOLS_UNCONFINED', `invalid tool rule in target-bound allowedTools: ${rule}`, {
        rule,
      });
    }
    const groups = TOOL_WITH_SPECIFIER.exec(rule)?.groups;
    const tool = groups?.tool ?? rule;
    const specifier = groups?.specifier;
    if (specifier !== undefined && WRITE_TOOLS.has(tool)) {
      if (writeToolSpecifierTargetsDotGit(specifier)) {
        throw new RunApprovalError('TOOLS_UNCONFINED', `write tool rule cannot target .git: ${rule}`, { rule });
      }
    }
  }
}
