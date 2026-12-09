/**
 * `run manifest <request.json> …` — offline render of a real-run manifest (ADR-0020, AGX-R1).
 *
 * Dynamically imported by the dispatcher before `./run-command` is ever loaded, so this path never
 * loads executors or the orchestrator loop and never spawns anything. Zero spend.
 */
import { parseArgs } from 'node:util';
import type { RepositoryGoalRequest } from '../contracts/request';
import { loadRunRequest } from '../run/request-to-run';
import type { TargetBoundManifest, TargetBoundManifestInputs, TargetBoundRequiredCheck } from '../target-bound/manifest';
import { readArtifactVersion } from './artifact-version';
import type { CommandOutput } from './commands';
import { CliUsageError } from './errors';
import {
  buildRunManifest,
  computeManifestHash,
  type RunManifest,
} from './run-manifest';

/** Flags shared by `run manifest` and `run approve`: the same flags must yield the same manifest. */
export const RUN_MANIFEST_OPTIONS = {
  json: { type: 'boolean', default: false },
  profile: { type: 'string' },
  model: { type: 'string' },
  'max-turns': { type: 'string' },
  'per-action-usd': { type: 'string' },
  'total-usd': { type: 'string' },
  'action-timeout-ms': { type: 'string' },
  'run-wall-clock-ms': { type: 'string' },
  'auth-mode': { type: 'string' },
  'allowed-tool': { type: 'string', multiple: true },
  'disallowed-tool': { type: 'string', multiple: true },
  'expires-in-minutes': { type: 'string' },
  // Evidence destinations are approved with the manifest (AGX-R8a).
  'bundle-dir': { type: 'string' },
  'spend-ledger': { type: 'string' },
} as const;

export const TARGET_BOUND_MANIFEST_OPTIONS = {
  'target-bound': { type: 'boolean', default: false },
  'base-sha': { type: 'string' },
  prompt: { type: 'string' },
  'allowed-path': { type: 'string', multiple: true },
  'required-check': { type: 'string', multiple: true },
  'ro-mount': { type: 'string', multiple: true },
  'max-attempts': { type: 'string' },
} as const;

export const ALL_RUN_MANIFEST_OPTIONS = {
  ...RUN_MANIFEST_OPTIONS,
  ...TARGET_BOUND_MANIFEST_OPTIONS,
} as const;

/** Derived from the options table, so a flag added there is typed here automatically. */
export type ManifestFlagValues = ReturnType<typeof parseArgs<{ options: typeof RUN_MANIFEST_OPTIONS }>>['values'];
export type AllManifestFlagValues = ReturnType<typeof parseArgs<{ options: typeof ALL_RUN_MANIFEST_OPTIONS }>>['values'];

/** No approval challenge: `run approve` mints a fresh one per ceremony and shows it only on the
 *  controlling terminal, so nothing printed here can stand in for the operator's review (AGX-R2). */
export type RunManifestOutput = { manifest: RunManifest; manifestHash: string };
export type AnyRunManifestOutput = { manifest: RunManifest | TargetBoundManifest; manifestHash: string };

type RequiredFlag = 'profile' | 'max-turns' | 'per-action-usd' | 'total-usd' | 'auth-mode' | 'bundle-dir' | 'spend-ledger';
type OptionalIntegerFlag = 'action-timeout-ms' | 'run-wall-clock-ms' | 'expires-in-minutes';

function required(values: ManifestFlagValues, flag: RequiredFlag): string {
  const value = values[flag];
  if (typeof value !== 'string' || value === '') throw new CliUsageError(`--${flag} is required`);
  return value;
}

function integerFlag(flag: string, raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new CliUsageError(`--${flag} must be a non-negative integer, got '${raw}'`);
  }
  return value;
}

function usdFlag(flag: string, raw: string): number {
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new CliUsageError(`--${flag} must be a decimal USD amount, got '${raw}'`);
  return Number(raw);
}

function parseRequiredCheckJson(raw: string): TargetBoundRequiredCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new CliUsageError(
      `--required-check must be JSON {"id":"...","command":"...","cwd":"..."}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliUsageError('--required-check must be a JSON object with id, command, and cwd');
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.id !== 'string' || typeof rec.command !== 'string' || typeof rec.cwd !== 'string') {
    throw new CliUsageError('--required-check object must have string fields id, command, and cwd');
  }
  return { id: rec.id, command: rec.command, cwd: rec.cwd };
}

export function isTargetBoundManifestFlags(values: AllManifestFlagValues): boolean {
  return (
    values['target-bound'] === true ||
    values['base-sha'] !== undefined ||
    values.prompt !== undefined ||
    (values['allowed-path']?.length ?? 0) > 0 ||
    (values['required-check']?.length ?? 0) > 0 ||
    (values['ro-mount']?.length ?? 0) > 0 ||
    values['max-attempts'] !== undefined
  );
}

/** Builds the manifest from already-parsed flags; range violations surface as MANIFEST_INVALID.
 *  Also returns the loaded request so the approval ceremony can show what is being approved. */
export async function manifestFromFlags(
  values: ManifestFlagValues,
  positionals: string[],
  verb: string,
): Promise<RunManifestOutput & { request: RepositoryGoalRequest }> {
  if (positionals.length !== 1) {
    throw new CliUsageError(`${verb} requires exactly one <request.json> positional argument`);
  }
  const request = await loadRunRequest(positionals[0]!);
  // Absent optional flags stay undefined: `buildRunManifest` owns every default.
  const optional = (flag: OptionalIntegerFlag): number | undefined => {
    const raw = values[flag];
    return raw === undefined ? undefined : integerFlag(flag, raw);
  };
  const manifest = buildRunManifest({
    engineVersion: await readArtifactVersion(),
    request,
    profileId: required(values, 'profile'),
    allowedTools: values['allowed-tool'] ?? [],
    maxTurns: integerFlag('max-turns', required(values, 'max-turns')),
    perActionUsd: usdFlag('per-action-usd', required(values, 'per-action-usd')),
    totalUsd: usdFlag('total-usd', required(values, 'total-usd')),
    authMode: required(values, 'auth-mode'),
    model: values.model,
    disallowedTools: values['disallowed-tool'],
    actionTimeoutMs: optional('action-timeout-ms'),
    runWallClockMs: optional('run-wall-clock-ms'),
    expiresInMinutes: optional('expires-in-minutes'),
    bundleDir: required(values, 'bundle-dir'),
    spendLedgerPath: required(values, 'spend-ledger'),
  });
  const manifestHash = computeManifestHash(manifest);
  return { manifest, manifestHash, request };
}

/**
 * Pure flag → `TargetBoundManifestInputs` mapping shared by `run manifest`/`run approve` and the
 * Protocol v3 real run (TBX-R29), so the same flags always recompute the same manifest. `baseSha`
 * is passed in: the manifest verbs verify it against the repository first, while the real run
 * leaves that check to the engine's refusal order (TBX-R11).
 */
export function targetBoundManifestInputsFromFlags(
  values: AllManifestFlagValues,
  request: RepositoryGoalRequest,
  engineVersion: string,
  baseSha: string,
): TargetBoundManifestInputs {
  const optional = (flag: OptionalIntegerFlag): number | undefined => {
    const raw = values[flag];
    return raw === undefined ? undefined : integerFlag(flag, raw);
  };
  const requiredChecks = (values['required-check'] ?? []).map(parseRequiredCheckJson);
  const maxAttemptsRaw = values['max-attempts'];
  const maxAttempts = maxAttemptsRaw === undefined ? undefined : integerFlag('max-attempts', maxAttemptsRaw);
  return {
    engineVersion,
    request,
    baseSha,
    ...(values.prompt !== undefined ? { milestonePrompt: values.prompt } : {}),
    allowedPaths: values['allowed-path'] ?? [],
    requiredChecks,
    ...(values['ro-mount'] !== undefined ? { roMounts: values['ro-mount'] } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    allowedTools: values['allowed-tool'] ?? [],
    maxTurns: integerFlag('max-turns', required(values, 'max-turns')),
    perActionUsd: usdFlag('per-action-usd', required(values, 'per-action-usd')),
    totalUsd: usdFlag('total-usd', required(values, 'total-usd')),
    authMode: required(values, 'auth-mode'),
    model: values.model,
    disallowedTools: values['disallowed-tool'],
    actionTimeoutMs: optional('action-timeout-ms'),
    runWallClockMs: optional('run-wall-clock-ms'),
    expiresInMinutes: optional('expires-in-minutes'),
    bundleDir: required(values, 'bundle-dir'),
    spendLedgerPath: required(values, 'spend-ledger'),
  };
}

export async function targetBoundManifestFromFlags(
  values: AllManifestFlagValues,
  positionals: string[],
  verb: string,
): Promise<{ manifest: TargetBoundManifest; manifestHash: string; request: RepositoryGoalRequest }> {
  if (values.profile !== undefined) {
    throw new CliUsageError(`${verb} cannot combine --profile with target-bound flags`);
  }
  if (positionals.length !== 1) {
    throw new CliUsageError(`${verb} requires exactly one <request.json> positional argument`);
  }
  const request = await loadRunRequest(positionals[0]!);
  const [{ buildTargetBoundManifest, computeTargetBoundManifestHash, validateTargetBoundRoMounts }, { validateTargetBoundBaseSha }] =
    await Promise.all([import('../target-bound/manifest'), import('../target-bound/checkout')]);

  const { baseSha } = validateTargetBoundBaseSha(request.target.repository, values['base-sha']);
  const manifest = buildTargetBoundManifest(targetBoundManifestInputsFromFlags(values, request, await readArtifactVersion(), baseSha));
  validateTargetBoundRoMounts(manifest.targetRepository, manifest.roMounts);
  const manifestHash = computeTargetBoundManifestHash(manifest);
  return { manifest, manifestHash, request };
}

export async function anyManifestFromFlags(
  values: AllManifestFlagValues,
  positionals: string[],
  verb: string,
): Promise<AnyRunManifestOutput & { request: RepositoryGoalRequest }> {
  if (isTargetBoundManifestFlags(values)) {
    return targetBoundManifestFromFlags(values, positionals, verb);
  }
  return manifestFromFlags(values, positionals, verb);
}

export async function runRunManifest(argv: string[]): Promise<CommandOutput<AnyRunManifestOutput>> {
  const { values, positionals } = parseArgs({ args: argv, options: ALL_RUN_MANIFEST_OPTIONS, allowPositionals: true });
  const { manifest, manifestHash } = await anyManifestFromFlags(values, positionals, 'run manifest');
  return { json: values.json === true, output: { manifest, manifestHash } };
}
