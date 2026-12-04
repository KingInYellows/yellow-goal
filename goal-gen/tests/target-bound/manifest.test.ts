/**
 * TBX-R5, R8, R9, R13 / A3: target-bound manifest determinism, validation, BASE_SHA_UNKNOWN,
 * RO_MOUNT_INVALID, unreachable bypass mode, and SandboxPreflightProof gating.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunApprovalError } from '../../backend/src/cli/errors';
import { RepositoryGoalRequestSchema } from '../../backend/src/contracts/request';
import { canonicalJson } from '../../backend/src/packs/canonical-json';
import { createSandboxPreflightProof } from '../../backend/src/sandbox/types';
import {
  TARGET_BOUND_MANIFEST_DEFAULTS,
  TargetBoundManifestSchema,
  TargetBoundManifestSchemaVersion,
  TargetBoundProtocolId,
  assertTargetBoundToolsAllowed,
  buildTargetBoundManifest,
  computeTargetBoundManifestHash,
  couldDirectoryContainAllowedPaths,
  isPathAllowed,
  validateTargetBoundBaseSha,
  validateTargetBoundRoMounts,
  type TargetBoundManifestInputs,
} from '../../backend/src/target-bound';
import { requestExecutionSample as rawRequestSample } from '../contracts/support/samples';

const BYPASS_MODE = ['bypass', 'Permissions'].join('');
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const targetBoundDir = path.join(packageRoot, 'backend/src/target-bound');

function runGit(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

let tempDir: string;
let repoDir: string;
let evidenceParent: string;
let baseSha: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-manifest-'));
  repoDir = path.join(tempDir, 'repo');
  evidenceParent = realpathSync(tempDir);
  await mkdir(path.join(repoDir, 'src', 'sub'), { recursive: true });
  await mkdir(path.join(repoDir, 'deps'), { recursive: true });
  await writeFile(path.join(repoDir, 'src', 'index.ts'), 'export const value = 1;\n', 'utf8');
  await writeFile(path.join(repoDir, 'src', 'sub', 'foo.ts'), 'export const foo = 1;\n', 'utf8');
  await writeFile(path.join(repoDir, 'deps', 'lib.txt'), 'dep\n', 'utf8');

  runGit(repoDir, ['init', '-q']);
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['-c', 'user.name=test', '-c', 'user.email=test@invalid', 'commit', '-q', '-m', 'init']);
  baseSha = runGit(repoDir, ['rev-parse', 'HEAD']);
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function makeInputs(overrides: Partial<TargetBoundManifestInputs> = {}): TargetBoundManifestInputs {
  const request = RepositoryGoalRequestSchema.parse({
    ...rawRequestSample,
    target: { repository: repoDir },
  });
  return {
    engineVersion: '0.4.0',
    request,
    baseSha,
    milestonePrompt: 'Update src/index.ts and verify tests.',
    allowedPaths: ['src/**'],
    requiredChecks: [{ id: 'test', command: 'node -e "process.exit(0)"', cwd: '.' }],
    roMounts: ['deps'],
    maxAttempts: 2,
    allowedTools: ['Read', 'Edit', 'Bash(node *)'],
    maxTurns: 8,
    perActionUsd: 1,
    totalUsd: 3,
    authMode: 'subscription',
    bundleDir: path.join(evidenceParent, 'bundle'),
    spendLedgerPath: path.join(evidenceParent, 'spend.jsonl'),
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RunApprovalError);
    expect((err as RunApprovalError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunApprovalError(${code})`);
}

describe('target-bound manifest (TBX-R8, R9, R13)', () => {
  it('renders identical inputs to byte-identical manifests and manifestHash', () => {
    const a = buildTargetBoundManifest(makeInputs());
    const b = buildTargetBoundManifest(makeInputs());
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(computeTargetBoundManifestHash(a)).toBe(computeTargetBoundManifestHash(b));
    expect(a.schemaVersion).toBe(TargetBoundManifestSchemaVersion);
    expect(a.protocolId).toBe(TargetBoundProtocolId);
    expect(a.permissionMode).toBe('acceptEdits');
  });

  it('normalizes and deduplicates allowedPaths, roMounts, and allowedTools', () => {
    const a = buildTargetBoundManifest(
      makeInputs({
        allowedPaths: ['./src/**', 'README.md/', 'src/**'],
        roMounts: ['./deps/', 'deps'],
        allowedTools: ['Edit', ' Read', 'Edit'],
      }),
    );
    const b = buildTargetBoundManifest(
      makeInputs({
        allowedPaths: ['README.md', 'src/**'],
        roMounts: ['deps'],
        allowedTools: ['Read', 'Edit'],
      }),
    );
    expect(a.allowedPaths).toEqual(['README.md', 'src/**']);
    expect(a.roMounts).toEqual(['deps']);
    expect(a.allowedTools).toEqual(['Edit', 'Read']);
    expect(computeTargetBoundManifestHash(a)).toBe(computeTargetBoundManifestHash(b));
  });

  it('changes manifestHash when any bound field changes', () => {
    const baseline = computeTargetBoundManifestHash(buildTargetBoundManifest(makeInputs()));
    const variants: Array<Partial<TargetBoundManifestInputs>> = [
      { engineVersion: '0.5.0' },
      { milestonePrompt: 'Different prompt' },
      { allowedPaths: ['src/index.ts'] },
      { requiredChecks: [{ id: 'test2', command: 'node -e "process.exit(0)"', cwd: '.' }] },
      { requiredChecks: [{ id: 'test', command: 'node -e "process.exit(1)"', cwd: '.' }] },
      { requiredChecks: [{ id: 'test', command: 'node -e "process.exit(0)"', cwd: 'src' }] },
      { roMounts: [] },
      { maxAttempts: 3 },
      { model: 'sonnet' },
      { allowedTools: ['Read'] },
      { disallowedTools: ['Write'] },
      { maxTurns: 9 },
      { perActionUsd: 0.5 },
      { totalUsd: 4 },
      { actionTimeoutMs: 100_000 },
      { runWallClockMs: 200_000 },
      { authMode: 'api-key' },
      { expiresInMinutes: 15 },
      { bundleDir: path.join(evidenceParent, 'other-bundle') },
      { spendLedgerPath: path.join(evidenceParent, 'other-spend.jsonl') },
    ];
    for (const override of variants) {
      expect(computeTargetBoundManifestHash(buildTargetBoundManifest(makeInputs(override)))).not.toBe(baseline);
    }
  });

  it('applies TARGET_BOUND_MANIFEST_DEFAULTS cleanly', () => {
    const { maxAttempts: _ma, roMounts: _ro, ...base } = makeInputs();
    const manifest = buildTargetBoundManifest(base);
    expect(manifest.maxAttempts).toBe(TARGET_BOUND_MANIFEST_DEFAULTS.maxAttempts);
    expect(manifest.roMounts).toEqual([]);
    expect(manifest.model).toBe(TARGET_BOUND_MANIFEST_DEFAULTS.model);
  });

  it('refuses invalid target-bound manifest inputs with MANIFEST_INVALID', () => {
    const invalidCases: Array<Partial<TargetBoundManifestInputs>> = [
      { allowedPaths: [] },
      { allowedPaths: ['.git'] },
      { allowedPaths: ['.git/config'] },
      { allowedPaths: ['.GIT/**'] },
      { allowedPaths: ['../outside'] },
      { allowedPaths: ['/abs/path'] },
      { allowedPaths: ['*'] },
      { allowedPaths: ['**'] },
      { allowedPaths: ['**/src/**'] },
      { requiredChecks: [] },
      {
        requiredChecks: [
          { id: 'dup', command: 'true', cwd: '.' },
          { id: 'dup', command: 'true', cwd: '.' },
        ],
      },
      { requiredChecks: [{ id: 'badcwd', command: 'true', cwd: '../escape' }] },
      { requiredChecks: [{ id: 'gitcwd', command: 'true', cwd: '.git' }] },
      { requiredChecks: [{ id: 'blank', command: '   \t\n ', cwd: '.' }] },
      { maxAttempts: 0 },
      { maxAttempts: 4 },
      { perActionUsd: 4, totalUsd: 3 },
      { totalUsd: 21 },
      { expiresInMinutes: 61 },
      { bundleDir: path.join(repoDir, 'bundle') },
      { spendLedgerPath: path.join(repoDir, 'spend.jsonl') },
      { spendLedgerPath: path.join(evidenceParent, 'bundle') },
      { disallowedTools: ['Edit'] },
    ];
    for (const override of invalidCases) {
      expectCode(() => buildTargetBoundManifest(makeInputs(override)), 'MANIFEST_INVALID');
    }

    const badRepoReq = RepositoryGoalRequestSchema.parse({
      ...rawRequestSample,
      target: { repository: 'https://github.com/example/repo.git' },
    });
    expectCode(() => buildTargetBoundManifest(makeInputs({ request: badRepoReq })), 'MANIFEST_INVALID');
  });

  it('refuses a request that does not declare the target writable (RR21 parity)', () => {
    const base = makeInputs().request;
    const nonWritable = [
      { constraints: { ...base.constraints, readOnlyTarget: true } },
      { constraints: { ...base.constraints, allowTargetEdits: false } },
      { constraints: undefined },
      { orchestration: { ...base.orchestration, permissionProfile: 'inspect' } },
      { orchestration: { ...base.orchestration, permissionProfile: undefined } },
    ];
    for (const patch of nonWritable) {
      const request = RepositoryGoalRequestSchema.parse({ ...base, ...patch });
      expectCode(() => buildTargetBoundManifest(makeInputs({ request })), 'MANIFEST_INVALID');
    }
  });

  it('validates couldDirectoryContainAllowedPaths for literal, *, and ** patterns', () => {
    expect(couldDirectoryContainAllowedPaths('src', ['src/**/foo.ts'])).toBe(true);
    expect(couldDirectoryContainAllowedPaths('src/sub', ['src/**/foo.ts'])).toBe(true);
    expect(couldDirectoryContainAllowedPaths('src/a/b/c', ['src/**/foo.ts'])).toBe(true);
    expect(couldDirectoryContainAllowedPaths('src/sub', ['src/*/foo.ts'])).toBe(true);
    expect(couldDirectoryContainAllowedPaths('src/sub/deep', ['src/*/foo.ts'])).toBe(false);
    expect(couldDirectoryContainAllowedPaths('other/sub', ['src/**/foo.ts'])).toBe(false);
    expect(couldDirectoryContainAllowedPaths('.git', ['src/**'])).toBe(false);
    expect(isPathAllowed('.git/HEAD', ['src/**'])).toBe(false);

    // Non-standalone ** embedded inside a segment only matches within that single segment
    expect(isPathAllowed('src/xa/foo.ts', ['src/**a/foo.ts'])).toBe(true);
    expect(couldDirectoryContainAllowedPaths('src/xa', ['src/**a/foo.ts'])).toBe(true);
    expect(isPathAllowed('src/sub/xa/foo.ts', ['src/**a/foo.ts'])).toBe(false);
    expect(couldDirectoryContainAllowedPaths('src/sub', ['src/**a/foo.ts'])).toBe(false);
    expect(isPathAllowed('src/axyz/foo.ts', ['src/a**/foo.ts'])).toBe(true);
    expect(couldDirectoryContainAllowedPaths('src/axyz', ['src/a**/foo.ts'])).toBe(true);
    expect(isPathAllowed('src/a/sub/foo.ts', ['src/a**/foo.ts'])).toBe(false);
    expect(couldDirectoryContainAllowedPaths('src/a/sub', ['src/a**/foo.ts'])).toBe(false);
  });

  it('rejects missing, short, branch, tree OID, and unknown baseSha with BASE_SHA_UNKNOWN (TBX-R9)', () => {
    expectCode(() => validateTargetBoundBaseSha(repoDir, undefined), 'BASE_SHA_UNKNOWN');
    expectCode(() => validateTargetBoundBaseSha(repoDir, baseSha.slice(0, 12)), 'BASE_SHA_UNKNOWN');
    expectCode(() => validateTargetBoundBaseSha(repoDir, 'main'), 'BASE_SHA_UNKNOWN');
    expectCode(() => validateTargetBoundBaseSha(repoDir, '0'.repeat(40)), 'BASE_SHA_UNKNOWN');
    const treeSha = runGit(repoDir, ['rev-parse', `${baseSha}^{tree}`]);
    expectCode(() => validateTargetBoundBaseSha(repoDir, treeSha), 'BASE_SHA_UNKNOWN');
  });

  it('rejects missing, symlinked, escaping, root, and .git roMounts with RO_MOUNT_INVALID (TBX-R9)', async () => {
    expect(() => validateTargetBoundRoMounts(repoDir, ['deps'])).not.toThrow();
    expectCode(() => validateTargetBoundRoMounts(repoDir, ['missing-dir']), 'RO_MOUNT_INVALID');
    expectCode(() => validateTargetBoundRoMounts(repoDir, ['../outside']), 'RO_MOUNT_INVALID');
    expectCode(() => validateTargetBoundRoMounts(repoDir, ['.']), 'RO_MOUNT_INVALID');
    expectCode(() => validateTargetBoundRoMounts(repoDir, ['.git/hooks']), 'RO_MOUNT_INVALID');

    const outside = path.join(tempDir, 'outside-mount');
    await mkdir(outside);
    await symlink(outside, path.join(repoDir, 'sym-mount'));
    expectCode(() => validateTargetBoundRoMounts(repoDir, ['sym-mount']), 'RO_MOUNT_INVALID');

    await mkdir(path.join(repoDir, 'parent-real'));
    await symlink(outside, path.join(repoDir, 'parent-sym'));
    await writeFile(path.join(outside, 'file.txt'), 'x', 'utf8');
    expectCode(() => validateTargetBoundRoMounts(repoDir, ['parent-sym/file.txt']), 'RO_MOUNT_INVALID');
  });

  it('makes bypassPermissions unrepresentable and enforces SandboxPreflightProof for Bash (TBX-R5, R13)', () => {
    const manifest = buildTargetBoundManifest(makeInputs());
    expect(TargetBoundManifestSchema.safeParse({ ...manifest, permissionMode: BYPASS_MODE }).success).toBe(false);
    expectCode(() => assertTargetBoundToolsAllowed(manifest.allowedTools, undefined), 'SANDBOX_UNAVAILABLE');
    expectCode(
      () => assertTargetBoundToolsAllowed(manifest.allowedTools, { adapter: 'fake', verifiedAt: 'now', capabilities: { userns: true, pidns: true, netns: true } }),
      'SANDBOX_UNAVAILABLE',
    );
    const proof = createSandboxPreflightProof({
      adapter: 'bwrap',
      capabilities: { userns: true, pidns: true, netns: true },
    });
    expect(() => assertTargetBoundToolsAllowed(manifest.allowedTools, proof)).not.toThrow();
    expect(() =>
      assertTargetBoundToolsAllowed(['Read', 'Edit', 'Edit(./src/**)', 'Write(./src/**)', 'Write(.gitignore)', 'Write(.github/**)', 'Write'], proof),
    ).not.toThrow();

    for (const caps of [
      { userns: false, pidns: true, netns: true },
      { userns: true, pidns: false, netns: true },
      { userns: true, pidns: true, netns: false },
    ]) {
      const partialProof = createSandboxPreflightProof({ adapter: 'bwrap', capabilities: caps });
      expectCode(() => assertTargetBoundToolsAllowed(manifest.allowedTools, partialProof), 'SANDBOX_UNAVAILABLE');
    }

    for (const badWriteRule of [
      'Write(.git/config)',
      'Write(.git*)',
      'Write(.git?)',
      'Write(./**/.git*)',
      'Write(*)',
      'Write(./**)',
      'Edit(*/config)',
      'MultiEdit(.g[i]t/config)',
      'Write({.git,src})',
      'Write(src/../*)',
    ]) {
      expectCode(() => assertTargetBoundToolsAllowed([badWriteRule], proof), 'TOOLS_UNCONFINED');
    }
  });

  it('rejects brace-with-slash, nested-brace, empty-alt, unbalanced, escaped, and cap-overflow .git write rules while allowing safe brace globs', () => {
    const proof = createSandboxPreflightProof({
      adapter: 'bwrap',
      capabilities: { userns: true, pidns: true, netns: true },
    });

    expect(() =>
      assertTargetBoundToolsAllowed(
        [
          'Write({src,tests}/**)',
          'Edit({./src/**,./lib/**})',
          'Write(src/{a,b}/*.ts)',
          'MultiEdit({src,lib}/{index,main}.ts)',
        ],
        proof,
      ),
    ).not.toThrow();

    for (const badBraceRule of [
      'Write({.git/config,src/index.ts})',
      'Write({.git*,src/**})',
      'Edit({src/**,.git/**})',
      'Write(src/{a,.git/config})',
      'Write({a,{.git,b}})',
      'Write({{.git},src})',
      'Write(src/{a,{.git,b}}/file)',
      'Write({,.git/config})',
      'Write({.git,src)',
      'Write(.git,src})',
      'Write({{a,b})',
      'Write(\\{.git,src\\})',
      'Write(src/\\{a,b\\})',
      'Write({.g,x}{it,y})',
      'Write(src/{a,../.git/config})',
      'Write(src\\**\\.git*)',
      'Write(.g\\it)',
      'Write({a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b})',
    ]) {
      expectCode(() => assertTargetBoundToolsAllowed([badBraceRule], proof), 'TOOLS_UNCONFINED');
    }
  });

  it('handles conservative character classes, unclosed brackets, and negated ranges without .git bypasses', () => {
    const proof = createSandboxPreflightProof({
      adapter: 'bwrap',
      capabilities: { userns: true, pidns: true, netns: true },
    });

    for (const badClassRule of [
      'Write([.]git)',
      'Write(.g[a-z]t)',
      'Write(.g[!a]t)',
      'Write(.g[^a]t)',
      'Write([].]git)',
      'Write([.-0]git)',
      'Write(.g[it)',
      'Write(src/[unclosed)',
      'Write(.g[z-a]t)',
    ]) {
      expectCode(() => assertTargetBoundToolsAllowed([badClassRule], proof), 'TOOLS_UNCONFINED');
    }

    expect(() =>
      assertTargetBoundToolsAllowed(['Write([a-z]git)', 'Write([a-z]*)', 'Write(src/[0-9].ts)'], proof),
    ).not.toThrow();
  });

  it('rejects negated/mixed-case classes, uppercase .git rules, POSIX bracket classes, and backslash+class .git rules without false positives', () => {
    const proof = createSandboxPreflightProof({
      adapter: 'bwrap',
      capabilities: { userns: true, pidns: true, netns: true },
    });

    for (const badRule of [
      // Negated and mixed-case character classes
      'Write(.g[^A-Z]t)',
      'Write(.g[!A-Z]t)',
      'Write(.g[^I]t)',
      'Write(.g[!I]t)',
      'Write(.[^G]it)',
      'Write(.gi[!T])',
      'Write(.g[^A-Z]t/config)',
      'Write(.g[^a-z]t)',
      'Write(.g[!i]t)',
      'Write(.g[A-Z]t)',
      'Write(.g[A-z]t)',
      'Write(.g[^]A-Z]t)',
      'Write({.g[^A-Z]t,src})',
      // Uppercase literal/wildcard .git
      'Write(.GIT)',
      'Write(.Git/config)',
      'Write(.G*T)',
      'Write(.G?T)',
      'Write(src/**/.GIT*)',
      'Write(.G\\IT)',
      'Write(.G[I]T/config)',
      'Write(.G[i]t/hooks/pre-commit)',
      // POSIX bracket sub-expressions (fail closed)
      'Write(.g[[:alpha:]]t)',
      'Write(.g[[:lower:]]t)',
      'Write(.g[[:print:]]t)',
      'Write(.g[[:upper:]]t)',
      'Write(.g[^[:upper:]]t)',
      'Write([[:punct:]]git)',
      'Write(.g[[:alpha:]]t/config)',
      'Write(.g[[:alpha:)',
      'Write(.g[[=i=]]t)',
      'Write(.g[[.i.]]t)',
      'Write(.g[0-[:alpha:]]t)',
      // Backslash + character-class rules
      'Write(.g[\\A-Z]t)',
      'Write(.g[a\\-z]t)',
      'Write(.g[a\\-\\z]t)',
      'Write(.g[^\\\\]t)',
      'Write(src/[a\\-z]/.git)',
      'Write({.g\\[!A-Z]t,src})',
    ]) {
      expectCode(() => assertTargetBoundToolsAllowed([badRule], proof), 'TOOLS_UNCONFINED');
    }

    expect(() =>
      assertTargetBoundToolsAllowed(
        [
          'Write([a-z]git)',
          'Write([A-Z]git)',
          'Write(src/[0-9].ts)',
          'Write(.g[!gGiI]t)',
          'Write(.g[!iI]t)',
          'Write(.g[^iI]t)',
          'Write(.g[^a-zA-Z]t)',
          'Write(.g[^A-z]t)',
          'Write(.g[[]i]t)',
          'Write(SRC/**)',
          'Write(.GITIGNORE)',
          'Write(.GITHUB/**)',
        ],
        proof,
      ),
    ).not.toThrow();

    expect(isPathAllowed('SRC/index.ts', ['src/**'])).toBe(false);
    expect(isPathAllowed('src/index.ts', ['SRC/**'])).toBe(false);
  });

  it('bounds adversarial repeated-wildcard, *?*, **/**/**, and brace-amplified checks under 50ms (no ReDoS)', () => {
    const proof = createSandboxPreflightProof({
      adapter: 'bwrap',
      capabilities: { userns: true, pidns: true, netns: true },
    });

    const measureMs = (fn: () => void): number => {
      const start = performance.now();
      fn();
      return performance.now() - start;
    };

    const allowedRules = [
      `Write(${'*'.repeat(200)}x)`,
      `Write(${'*?'.repeat(35)}x)`,
      `Write(${'*'.repeat(45)}${'{a,b}'.repeat(6)}\\x)`,
    ];
    for (const rule of allowedRules) {
      const elapsed = measureMs(() => assertTargetBoundToolsAllowed([rule], proof));
      expect(elapsed, rule).toBeLessThan(50);
    }

    const rejectedElapsed = measureMs(() =>
      expectCode(() => assertTargetBoundToolsAllowed([`Write(${'*'.repeat(200)}.git)`], proof), 'TOOLS_UNCONFINED'),
    );
    expect(rejectedElapsed).toBeLessThan(50);

    const repeatedStars = `${'*'.repeat(200)}x`;
    const pathElapsed = measureMs(() => {
      expect(isPathAllowed('.git', [repeatedStars])).toBe(false);
      expect(isPathAllowed('src/index.ts', [repeatedStars])).toBe(false);
      expect(isPathAllowed(`src/${'a'.repeat(200)}y`, [`src/${repeatedStars}`])).toBe(false);
      expect(isPathAllowed(`src/${'a'.repeat(200)}x`, [`src/${repeatedStars}`])).toBe(true);
      expect(isPathAllowed(`src/${'a'.repeat(70)}y`, [`src/${'*?'.repeat(35)}x`])).toBe(false);
      expect(isPathAllowed(`src/${'a'.repeat(70)}x`, [`src/${'*?'.repeat(35)}x`])).toBe(true);
      expect(isPathAllowed(`src/${'a/'.repeat(30)}y`, [`src/${'**/'.repeat(30)}x`])).toBe(false);
      expect(isPathAllowed(`src/${'a/'.repeat(30)}x`, [`src/${'**/'.repeat(30)}x`])).toBe(true);
      expect(
        couldDirectoryContainAllowedPaths(`src/${'a/'.repeat(25)}dir`, [`src/${'**/'.repeat(30)}x`]),
      ).toBe(true);
      expect(
        couldDirectoryContainAllowedPaths(`src/${'a'.repeat(70)}y`, [`src/${'*?'.repeat(35)}x`]),
      ).toBe(false);
    });
    expect(pathElapsed).toBeLessThan(50);
  });

  it('static scan: backend/src/target-bound/*.ts never names bypassPermissions, realRun, workerCommand, or worktree add', () => {
    const files = readdirSync(targetBoundDir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const source = readFileSync(path.join(targetBoundDir, file), 'utf8');
      expect(source, file).not.toContain(BYPASS_MODE);
      expect(source, file).not.toContain('realRun');
      expect(source, file).not.toContain('workerCommand');
      expect(source, file).not.toMatch(/worktree\s+add/);
    }
  });
});
