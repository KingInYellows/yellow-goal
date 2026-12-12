/**
 * TBX-R20, R21 / A4: held-descriptor COMPLETE bundle persistence, tamper rejection, consumed/expired
 * approval reproduction, roMounts provenance drift + --allow-ro-mount-drift override, and
 * fresh-process `acceptance reproduce` CLI dispatch.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ObservedFixtureError } from '../../backend/src/cli/errors';
import { ENGINE_SOURCES, implementationRevision, sha256File, sha256Hex } from '../../backend/src/cli/implementation-revision';
import { mintTargetBoundApprovalRecord, writeFileExclusive } from '../../backend/src/cli/run-approval';
import { consumeRunApproval, verifyTargetBoundApproval } from '../../backend/src/cli/run-approval-verifier';
import { RepositoryGoalRequestSchema } from '../../backend/src/contracts/request';
import { BwrapSandboxAdapter } from '../../backend/src/sandbox/bwrap-sandbox-adapter';
import {
  createSandboxPreflightProof,
  type SandboxAdapter,
  type SandboxExecRequest,
  type SandboxResult,
  type VerifierSandboxProfile,
} from '../../backend/src/sandbox/types';
import {
  TARGET_BOUND_COMPLETE_MARKER,
  TARGET_BOUND_ENGINE_SOURCES,
  TARGET_BOUND_MANIFEST_NAME,
  TARGET_BOUND_PATCH_NAME,
  TargetBoundBundleSchemaVersion,
  buildTargetBoundBundle,
  buildTargetBoundManifest,
  candidateRefName,
  captureSourceCanary,
  computeTargetBoundManifestHash,
  extractFilteredCandidatePatch,
  materializeDetachedBaseCheckout,
  persistTargetBoundBundleExclusive,
  publishCandidateBranch,
  readPersistedTargetBoundBundle,
  writeTargetBoundBundleArtifacts,
  reproduceTargetBoundBundle,
  targetBoundImplementationRevision,
  targetBoundSourceDigest,
  verifyTargetBoundPatch,
} from '../../backend/src/target-bound';
import { requestExecutionSample as rawRequestSample } from '../contracts/support/samples';

const probe = await new BwrapSandboxAdapter().preflight();
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cliEntry = path.join(packageRoot, 'backend/src/cli/index.ts');
const tsxCli = path.join(packageRoot, 'node_modules/tsx/dist/cli.mjs');

function runGit(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function shMockSandbox(): SandboxAdapter {
  return {
    kind: 'mock-reproduce-verifier',
    async preflight() {
      return {
        ok: true,
        adapter: 'mock-reproduce-verifier',
        proof: createSandboxPreflightProof({
          adapter: 'mock-reproduce-verifier',
          capabilities: { userns: true, pidns: true, netns: true },
        }),
      };
    },
    async runWorker() {
      throw new Error('not expected');
    },
    async runVerifier(profile: VerifierSandboxProfile, request: SandboxExecRequest): Promise<SandboxResult> {
      for (const mount of profile.roMounts) {
        if (mount.target) mkdirSync(mount.target, { recursive: true });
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
    },
  };
}

function spawnCliReproduce(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, cliEntry, 'acceptance', 'reproduce', ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
}

let tempDir: string;
let targetRepo: string;
let baseSha: string;
let approvalPath: string;
let bundleDir: string;
let approvalId: string;
let manifestHash: string;
let patchBytes: Buffer;
let verification: Awaited<ReturnType<typeof verifyTargetBoundPatch>>;

beforeEach(async () => {
  tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-bundle-')));
  targetRepo = path.join(tempDir, 'target');
  await mkdir(path.join(targetRepo, 'src'), { recursive: true });
  await mkdir(path.join(targetRepo, 'deps'), { recursive: true });
  await writeFile(path.join(targetRepo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  await writeFile(path.join(targetRepo, 'deps', 'lib.txt'), 'dep-v1\n', 'utf8');

  runGit(targetRepo, ['init', '-q']);
  runGit(targetRepo, ['add', 'src']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  baseSha = runGit(targetRepo, ['rev-parse', 'HEAD']);

  bundleDir = path.join(tempDir, 'bundle');
  const spendLedgerPath = path.join(tempDir, 'spend.jsonl');
  const request = RepositoryGoalRequestSchema.parse({
    ...rawRequestSample,
    target: { repository: targetRepo },
  });
  const manifest = buildTargetBoundManifest({
    engineVersion: '0.4.0',
    request,
    baseSha,
    milestonePrompt: 'Update v to 2',
    allowedPaths: ['src/**'],
    requiredChecks: [{ id: 'check', command: 'test -f src/app.ts', cwd: '.' }],
    roMounts: ['deps'],
    maxAttempts: 2,
    allowedTools: ['Read', 'Edit', 'Bash(node *)'],
    maxTurns: 8,
    perActionUsd: 1,
    totalUsd: 3,
    authMode: 'subscription',
    expiresInMinutes: 1,
    bundleDir,
    spendLedgerPath,
  });
  manifestHash = computeTargetBoundManifestHash(manifest);

  const mintedAt = new Date('2026-01-01T00:00:00.000Z');
  const record = mintTargetBoundApprovalRecord(manifest, { clock: () => mintedAt });
  approvalId = record.approvalId;
  approvalPath = path.join(tempDir, 'approval.json');
  await writeFileExclusive(approvalPath, `${JSON.stringify(record, null, 2)}\n`);

  // Consume the approval so we explicitly prove reproduce accepts consumed + expired approvals!
  const stateDir = path.join(tempDir, 'state');
  const verifiedApproval = await verifyTargetBoundApproval({
    approvalPath,
    expectedManifest: manifest,
    engineVersion: '0.4.0',
    clock: () => new Date('2026-01-01T00:00:30.000Z'),
    stateDir,
  });
  await consumeRunApproval(verifiedApproval, {
    clock: () => new Date('2026-01-01T00:00:30.000Z'),
    stateDir,
  });

  const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
  try {
    await writeFile(path.join(checkout.checkoutPath, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
    const extracted = extractFilteredCandidatePatch({
      checkoutPath: checkout.checkoutPath,
      baseGitDir: checkout.baseGitDir,
      baseSha,
      allowedPaths: ['src/**'],
      roMounts: ['deps'],
    });
    if (!extracted.ok) throw new Error('extract failed');
    patchBytes = extracted.patch;

    const verif = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: manifest.allowedPaths,
      requiredChecks: manifest.requiredChecks,
      roMounts: manifest.roMounts,
      candidatePatch: patchBytes,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(verif.accepted).toBe(true);
    verification = verif;

    const bundle = buildTargetBoundBundle({
      engineVersion: '0.4.0',
      approvalId,
      manifestHash,
      targetRepository: manifest.targetRepository,
      baseSha,
      allowedPaths: manifest.allowedPaths,
      roMounts: manifest.roMounts,
      roMountsProvenanceDigest: verif.roMountsProvenanceDigest,
      requiredChecks: manifest.requiredChecks,
      patchBytes,
      candidateTree: verif.candidateTree,
      candidateCommit: verif.candidateCommit,
      candidateBranch: null,
      outOfScopeChanges: extracted.outOfScopeChanges,
      attempts: [
        {
          attemptIndex: 1,
          candidateTree: verif.candidateTree,
          candidateCommit: verif.candidateCommit,
          outOfScopeChanges: extracted.outOfScopeChanges,
          outcomes: verif.outcomes,
          recorder: verif.recorder,
          decision: verif.decision,
        },
      ],
      decision: verif.decision,
    });
    persistTargetBoundBundleExclusive(bundleDir, bundle, patchBytes);
  } finally {
    await checkout.cleanup();
  }
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('target-bound bundle & reproduction (TBX-R20, R21)', () => {
  it('refuses overwriting an existing bundleDir and reproduces a consumed+expired approval cleanly', async () => {
    const { bundle } = await import('../../backend/src/target-bound').then((m) => ({
      bundle: m.readPersistedTargetBoundBundle(bundleDir).bundle,
    }));
    expect(() => persistTargetBoundBundleExclusive(bundleDir, bundle, patchBytes)).toThrow();

    const repro = await reproduceTargetBoundBundle({
      bundleDir,
      approvalPath,
      sandbox: shMockSandbox(),
    });
    expect(repro.schemaVersion).toBe(TargetBoundBundleSchemaVersion);
    expect(repro.verdict).toBe('verified');
    expect(repro.decision.accepted).toBe(true);
    expect(repro.roMountsProvenance.drifted).toBe(false);
    expect(repro.candidateTree).toBe(bundle.candidateTree);
    expect(repro.candidateCommit).toBe(bundle.candidateCommit);
  });

  it('refuses fresh-process replay after ref publication even with matching accepted artifacts', async () => {
    const { bundle } = readPersistedTargetBoundBundle(bundleDir);
    const ref = candidateRefName(approvalId);
    renameSync(bundleDir, path.join(tempDir, 'original'));
    const pending = writeTargetBoundBundleArtifacts(bundleDir, { ...bundle, candidateBranch: ref }, patchBytes);
    try {
      await publishCandidateBranch({
        targetRepository: targetRepo, baseSha, runId: approvalId, candidatePatch: patchBytes,
        expectedCandidateCommit: bundle.candidateCommit, verification, canary: captureSourceCanary(targetRepo),
      });
    } finally {
      pending.close(); // Simulate losing the process before COMPLETE, with durable artifacts.
    }
    expect(bundle.decision.accepted).toBe(true);
    expect(runGit(targetRepo, ['rev-parse', ref])).toBe(bundle.candidateCommit);
    const replay = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(replay.status).toBe(1);
    expect(replay.stdout).toBe('');
    expect(JSON.parse(replay.stderr)).toMatchObject({ error: { code: 'BUNDLE_INCOMPLETE' } });
    expect(runGit(targetRepo, ['rev-parse', ref])).toBe(bundle.candidateCommit);
  });

  it('a bundle moved before COMPLETE never receives the marker (TBX-R27 step 4)', async () => {
    const { bundle } = await import('../../backend/src/target-bound').then((m) => ({
      bundle: m.readPersistedTargetBoundBundle(bundleDir).bundle,
    }));
    const pendingDir = path.join(tempDir, 'pending-bundle');
    const pending = writeTargetBoundBundleArtifacts(pendingDir, bundle, patchBytes);
    renameSync(pendingDir, `${pendingDir}-moved`);
    mkdirSync(pendingDir);
    expect(() => pending.complete()).toThrow();
    expect(existsSync(path.join(`${pendingDir}-moved`, TARGET_BOUND_COMPLETE_MARKER))).toBe(false);
    expect(existsSync(path.join(pendingDir, TARGET_BOUND_COMPLETE_MARKER))).toBe(false);
  });

  it('detects roMounts provenance drift and allows explicit allowRoMountDrift override', async () => {
    await writeFile(path.join(targetRepo, 'deps', 'lib.txt'), 'dep-v2-drifted\n', 'utf8');

    await expect(
      reproduceTargetBoundBundle({ bundleDir, approvalPath, sandbox: shMockSandbox() }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ObservedFixtureError && err.code === 'RO_MOUNT_DRIFT');

    const freshDrift = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(freshDrift.status).toBe(1);
    expect(JSON.parse(freshDrift.stderr)).toMatchObject({ error: { code: 'RO_MOUNT_DRIFT' } });

    const overridden = await reproduceTargetBoundBundle({
      bundleDir,
      approvalPath,
      allowRoMountDrift: true,
      sandbox: shMockSandbox(),
    });
    expect(overridden.verdict).toBe('verified');
    expect(overridden.roMountsProvenance.drifted).toBe(true);
    expect(overridden.roMountsProvenance.driftAllowed).toBe(true);
  });

  it('fresh-process CLI fails closed on tampered bundle policy, tampered candidate.patch, and missing COMPLETE', async () => {
    // 1. Tamper requiredChecks in bundle manifest.json
    const manifestFile = path.join(bundleDir, TARGET_BOUND_MANIFEST_NAME);
    const originalManifestText = await readFile(manifestFile, 'utf8');
    const parsed = JSON.parse(originalManifestText) as {
      requiredChecks: Array<{ id: string; command: string; cwd: string }>;
      requiredChecksDigest: string;
    };
    parsed.requiredChecks = [{ id: 'weakened', command: 'true', cwd: '.' }];
    await writeFile(manifestFile, JSON.stringify(parsed, null, 2), 'utf8');

    const tamperedChecks = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(tamperedChecks.status).toBe(1);
    expect(JSON.parse(tamperedChecks.stderr)).toMatchObject({ error: { code: 'BUNDLE_INVALID' } });

    // Restore manifest.json, tamper candidate.patch to touch .git/config (checksum tamper fails first, then updated metadata tests path filter)
    await writeFile(manifestFile, originalManifestText, 'utf8');
    const evilPatch = Buffer.from(
      [
        'diff --git a/.git/config b/.git/config',
        'new file mode 100644',
        'index 0000000..e69de29',
        '--- /dev/null',
        '+++ b/.git/config',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(path.join(bundleDir, TARGET_BOUND_PATCH_NAME), evilPatch);
    const checksumTamper = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(checksumTamper.status).toBe(1);
    const checksumErr = JSON.parse(checksumTamper.stderr) as { error: { code: string; message: string } };
    expect(checksumErr.error.code).toBe('BUNDLE_INVALID');
    expect(checksumErr.error.message).toContain('does not match bundle metadata');

    // Update manifest candidatePatch sha256 + byteLength to match evilPatch so path filtering is exercised
    const evilManifest = JSON.parse(originalManifestText) as {
      candidatePatch: { path: string; sha256: string; byteLength: number };
    };
    evilManifest.candidatePatch.sha256 = sha256Hex(evilPatch);
    evilManifest.candidatePatch.byteLength = evilPatch.length;
    await writeFile(manifestFile, JSON.stringify(evilManifest, null, 2), 'utf8');

    const evilRepro = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(evilRepro.status).toBe(1);
    const evilErr = JSON.parse(evilRepro.stderr) as { error: { code: string; message: string } };
    expect(evilErr.error.code).toBe('BUNDLE_INVALID');
    expect(evilErr.error.message).toContain('.git/config');
    expect(evilErr.error.message).toContain('unauthorized');

    // Tamper candidate.patch with an allowed-path patch that fails to apply (candidateTree='') against a materialized bundle -> BUNDLE_INVALID
    const nonApplyingPatch = Buffer.from(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1 +1 @@',
        '-export const doesNotExist = 999;',
        '+export const v = 3;',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(path.join(bundleDir, TARGET_BOUND_PATCH_NAME), nonApplyingPatch);
    const nonApplyingManifest = JSON.parse(originalManifestText) as {
      candidatePatch: { path: string; sha256: string; byteLength: number };
    };
    nonApplyingManifest.candidatePatch.sha256 = sha256Hex(nonApplyingPatch);
    nonApplyingManifest.candidatePatch.byteLength = nonApplyingPatch.length;
    await writeFile(manifestFile, JSON.stringify(nonApplyingManifest, null, 2), 'utf8');

    await expect(
      reproduceTargetBoundBundle({ bundleDir, approvalPath, sandbox: shMockSandbox() }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ObservedFixtureError &&
        err.code === 'BUNDLE_INVALID' &&
        err.message.includes('candidateTree or candidateCommit does not match') &&
        err.message.includes('patch-apply-failed'),
    );

    // Missing COMPLETE -> BUNDLE_INCOMPLETE
    await rm(path.join(bundleDir, TARGET_BOUND_COMPLETE_MARKER));
    const missingComplete = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(missingComplete.status).toBe(1);
    expect(JSON.parse(missingComplete.stderr)).toMatchObject({ error: { code: 'BUNDLE_INCOMPLETE' } });
  });

  it('reproduces a bundle originally recorded with a non-applying candidate patch (empty candidateTree/Commit)', async () => {
    const failedBundleDir = path.join(tempDir, 'failed-bundle');
    const badPatch = Buffer.from(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1 +1 @@',
        '-export const missing = 999;',
        '+export const v = 3;',
        '',
      ].join('\n'),
      'utf8',
    );
    const verif = await verifyTargetBoundPatch({
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      requiredChecks: [{ id: 'check', command: 'test -f src/app.ts', cwd: '.' }],
      roMounts: ['deps'],
      candidatePatch: badPatch,
      sandbox: shMockSandbox(),
      timeoutMs: 10_000,
    });
    expect(verif.accepted).toBe(false);
    expect(verif.candidateTree).toBe('');
    expect(verif.candidateCommit).toBe('');

    const failedBundle = buildTargetBoundBundle({
      engineVersion: '0.4.0',
      approvalId,
      manifestHash,
      targetRepository: targetRepo,
      baseSha,
      allowedPaths: ['src/**'],
      roMounts: ['deps'],
      roMountsProvenanceDigest: verif.roMountsProvenanceDigest,
      requiredChecks: [{ id: 'check', command: 'test -f src/app.ts', cwd: '.' }],
      patchBytes: badPatch,
      candidateTree: verif.candidateTree,
      candidateCommit: verif.candidateCommit,
      candidateBranch: null,
      outOfScopeChanges: [],
      attempts: [
        {
          attemptIndex: 1,
          candidateTree: verif.candidateTree,
          candidateCommit: verif.candidateCommit,
          outOfScopeChanges: [],
          outcomes: verif.outcomes,
          recorder: verif.recorder,
          decision: verif.decision,
        },
      ],
      decision: verif.decision,
    });
    persistTargetBoundBundleExclusive(failedBundleDir, failedBundle, badPatch);

    const repro = await reproduceTargetBoundBundle({
      bundleDir: failedBundleDir,
      approvalPath,
      sandbox: shMockSandbox(),
    });
    expect(repro.verdict).toBe('verification-rejected');
    expect(repro.candidateTree).toBe('');
    expect(repro.candidateCommit).toBe('');
  });

  it('computes targetBoundImplementationRevision over ENGINE_SOURCES + target-bound + sandbox sources without mutating ENGINE_SOURCES', async () => {
    const { bundle } = await import('../../backend/src/target-bound').then((m) => ({
      bundle: m.readPersistedTargetBoundBundle(bundleDir).bundle,
    }));
    expect(bundle.implementationRevision).toBe(targetBoundImplementationRevision(manifestHash));
    expect(bundle.implementationRevision).not.toBe(implementationRevision(manifestHash));

    for (const src of ENGINE_SOURCES) {
      expect(TARGET_BOUND_ENGINE_SOURCES).toContain(src);
    }
    for (const dir of ['backend/src/target-bound', 'backend/src/sandbox']) {
      for (const file of readdirSync(path.join(packageRoot, dir)).filter((f) => f.endsWith('.ts'))) {
        expect(TARGET_BOUND_ENGINE_SOURCES).toContain(`${dir}/${file}`);
      }
    }
    const pieces = TARGET_BOUND_ENGINE_SOURCES.map(
      (name) => `${name}:${sha256File(path.join(packageRoot, name))}`,
    );
    expect(targetBoundSourceDigest()).toBe(sha256Hex(pieces.join('\n')));
    const mutated = pieces.map((piece) =>
      piece.startsWith('backend/src/target-bound/bundle.ts:') ? 'backend/src/target-bound/bundle.ts:00' : piece,
    );
    expect(sha256Hex(pieces.join('\n'))).not.toBe(sha256Hex(mutated.join('\n')));
  });
});

it('requires real bwrap when CI=true or GOAL_GEN_REQUIRE_BWRAP=1 (TBX-R35)', () => {
  if (process.env.CI === 'true' || process.env.GOAL_GEN_REQUIRE_BWRAP === '1') {
    expect(
      probe.ok,
      probe.ok ? undefined : `${probe.message}\nHints: ${probe.diagnostics.hints.join('; ')}`,
    ).toBe(true);
  }
});

describe.skipIf(!probe.ok)('fresh-process CLI acceptance reproduce inside real bwrap (TBX-R21)', () => {
  it('executes `acceptance reproduce` in a fresh process inside bwrap --unshare-net', async () => {
    const res = spawnCliReproduce([bundleDir, '--approval', approvalPath, '--json']);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      schemaVersion: string;
      verdict: string;
      decision: { accepted: boolean };
    };
    expect(parsed.schemaVersion).toBe(TargetBoundBundleSchemaVersion);
    expect(parsed.verdict).toBe('verified');
    expect(parsed.decision.accepted).toBe(true);
  });
});
